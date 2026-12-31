import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { constants, createWriteStream, type BigIntStats } from "node:fs"
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
} from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { pipeline } from "node:stream/promises"
import { promisify } from "node:util"

const source = "https://github.com/supersnug/opencode-plugin-manager.git"
const branch = "main"
const exec = promisify(execFile)
const decode = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
const openFile = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
const retire = Symbol("retire previous loader")

export type InstallSnapshot = {
  readonly configRoot: string
  readonly destination: string
  readonly backupPath?: string
  readonly rootID: string
  readonly previous?: TreeIdentity
}

type TreeIdentity = { readonly root: BigIntStats; readonly entries: string }

export type InstallStage = {
  readonly directory: string
  readonly scratch: string
  readonly dispose: () => Promise<void>
  readonly [retire]: (previous: TreeIdentity) => void
}

export type ValidatedInstallStage = InstallStage & { readonly checked: TreeIdentity }

/** Back up the existing user loader, if any, before asking about or touching a service. */
export async function backupInstallTarget(configRoot: string): Promise<InstallSnapshot> {
  if (!path.isAbsolute(configRoot) || path.resolve(configRoot) !== configRoot)
    throw new Error("Expected a resolved absolute user config directory.")
  const root = await ensureDirectory(configRoot)
  const destination = path.join(configRoot, "opm")
  const target = { configRoot, destination, rootID: id(root) }
  const previous = await destinationTree(target)
  if (!previous) return target

  const backups = path.join(configRoot, "opm-backups")
  const container = await ensureDirectory(backups)
  if (container.dev !== root.dev || (container.mode & 0o077n) !== 0n || container.uid !== BigInt(process.getuid?.() ?? 0))
    throw new Error(`OPM backup directory is not private: ${backups}`)
  const slot = await scratchDirectory(backups, "backup-", container)
  const backupPath = path.join(slot.path, "opm")
  try {
    const copied = await inspectTree(destination, previous.root.dev, { copyTo: backupPath })
    if (!matches(previous, copied)) throw changed(destination)
    const prepared = { ...target, previous, backupPath }
    await verifyInstallTarget(prepared)
    return prepared
  } catch (cause) {
    return cleanupAfter(cause, slot.dispose)
  }
}

/** Recheck after waiting for a decision and again inside the caller's publication exclusion. */
export async function verifyInstallTarget(snapshot: InstallSnapshot): Promise<void> {
  if (!matches(snapshot.previous, await destinationTree(snapshot))) throw changed(snapshot.destination)
}

/** Fetch into private same-filesystem scratch; the caller must dispose the returned stage. */
export async function fetchInstallStage(
  snapshot: InstallSnapshot,
  options: { readonly fetchTree?: (directory: string) => Promise<void> } = {},
): Promise<InstallStage> {
  await verifyInstallTarget(snapshot)
  const root = await physicalDirectory(snapshot.configRoot)
  if (id(root) !== snapshot.rootID) throw changed(snapshot.configRoot)
  const slot = await scratchDirectory(snapshot.configRoot, ".opm-install-", root, true)
  const directory = path.join(slot.path, "tree")
  try {
    await (options.fetchTree ?? cloneLoader)(directory)
    await slot.check()
    const staged = await physicalDirectory(directory)
    if (staged.dev !== root.dev) throw new Error("OPM staging must be on the user config filesystem.")
    const metadata = path.join(directory, ".git")
    const git = await entry(metadata)
    if (git) {
      if (!git.isDirectory() || git.dev !== staged.dev) throw new Error("Unexpected OPM Git checkout metadata.")
      await rejectMounts(metadata)
      await rm(metadata, { recursive: true })
    }
    return { directory, scratch: slot.path, dispose: slot.dispose, [retire]: slot.retirePrevious }
  } catch (cause) {
    return cleanupAfter(cause, slot.dispose)
  }
}

/** Parse the root module without loading it or resolving its dependencies. */
export async function validateInstallStage(stage: InstallStage): Promise<ValidatedInstallStage> {
  const root = await physicalDirectory(stage.directory)
  const checked = await inspectTree(stage.directory, root.dev, { staged: true })
  const loader = path.join(stage.directory, "loader.ts")
  const file = await entry(loader)
  if (!file?.isFile() || file.nlink !== 1n)
    throw new Error("Fetched OPM tree requires a regular, unlinked root loader.ts file.")
  const handle = await checkedFile(loader, file)
  const text = await handle.readFile("utf8").finally(() => handle.close())
  const transpiler = new Bun.Transpiler({ loader: "ts" })
  const exports = (() => {
    try {
      transpiler.transformSync(text)
      return transpiler.scan(text).exports
    } catch {
      throw new Error("Fetched OPM loader.ts could not be parsed as TypeScript.")
    }
  })()
  if (!exports.includes("bootstrap")) throw new Error("Fetched OPM loader.ts must declare a named bootstrap export.")
  if (!matches(checked, await inspectTree(stage.directory, root.dev, { staged: true }))) throw changed(stage.directory)
  return { ...stage, checked }
}

/** The caller must hold the managed-launch exclusion and verify service ownership before calling. */
export async function publishInstallStage(
  snapshot: InstallSnapshot,
  stage: ValidatedInstallStage,
  options: { readonly renameTree?: typeof rename } = {},
): Promise<void> {
  const move = options.renameTree ?? rename
  const checkStage = async () => {
    const actual = await inspectTree(stage.directory, stage.checked.root.dev, { staged: true })
    if (!matches(stage.checked, actual)) throw changed(stage.directory)
  }
  const destination = snapshot.destination
  if (path.dirname(stage.scratch) !== snapshot.configRoot || stage.directory !== path.join(stage.scratch, "tree"))
    throw new Error("OPM staging is not in this user config directory.")
  await checkStage()
  await verifyInstallTarget(snapshot)
  if (!snapshot.previous) {
    await move(stage.directory, destination)
    return
  }

  const parked = path.join(stage.scratch, "previous")
  if (await entry(parked)) throw changed(parked)
  await move(destination, parked)
  try {
    const original = await inspectTree(parked, snapshot.previous.root.dev)
    // Moving a directory changes its ctime, but not its inode, mtime or descendants.
    if (!matches(snapshot.previous, original, true)) throw changed(destination)
    await checkStage()
    if (await entry(destination)) throw changed(destination)
    await move(stage.directory, destination)
    stage[retire](original)
  } catch (cause) {
    try {
      const root = await physicalDirectory(snapshot.configRoot)
      if (id(root) !== snapshot.rootID || (await entry(destination))) throw changed(destination)
      await move(parked, destination)
    } catch (rollback) {
      throw new AggregateError(
        [cause, rollback],
        `Could not publish or restore the OPM loader. Previous tree retained at ${parked}.`,
      )
    }
    throw cause
  }
}

async function cloneLoader(directory: string) {
  // Clone from private scratch without user/system Git config, URL rewriting, hooks,
  // templates, credential helpers, submodule fetches or non-HTTPS transports.
  const cwd = path.dirname(directory)
  const env = {
    PATH: process.env.PATH?.split(path.delimiter).filter((candidate) => path.isAbsolute(candidate)).join(path.delimiter),
    HOME: cwd,
    XDG_CONFIG_HOME: cwd,
    SystemRoot: process.env.SystemRoot,
    GIT_ATTR_NOSYSTEM: "1",
    GIT_CEILING_DIRECTORIES: path.dirname(cwd),
    GIT_CONFIG_GLOBAL: os.devNull,
    GIT_CONFIG_SYSTEM: os.devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
  }
  await exec(
    "git",
    [
      "-c", "protocol.allow=never",
      "-c", "protocol.https.allow=always",
      "-c", "http.followRedirects=false",
      "-c", `core.hooksPath=${path.join(cwd, "disabled-hooks")}`,
      "-c", `core.attributesFile=${os.devNull}`,
      "-c", "core.protectHFS=true",
      "-c", "core.protectNTFS=true",
      "clone", "--template=", "--depth=1", "--single-branch", "--branch", branch, "--no-tags", "--no-recurse-submodules",
      "--", source, directory,
    ],
    { cwd, env, timeout: 120_000, windowsHide: true },
  ).catch((cause: unknown) => {
    const detail = errorCode(cause) === "ENOENT" ? " Git must be installed and available on PATH." : ""
    // Git errors may contain remote-controlled text or credentials; don't print raw stderr.
    throw new Error(`Could not fetch OPM from ${source} (branch ${branch}).${detail}`)
  })
}

async function destinationTree(snapshot: Pick<InstallSnapshot, "configRoot" | "destination" | "rootID">) {
  const root = await physicalDirectory(snapshot.configRoot)
  if (id(root) !== snapshot.rootID) throw changed(snapshot.configRoot)
  if (!(await entry(snapshot.destination))) return
  return inspectTree(snapshot.destination, root.dev)
}

async function inspectTree(
  directory: string,
  device: bigint,
  options: { readonly copyTo?: string; readonly staged?: boolean } = {},
): Promise<TreeIdentity> {
  await rejectMounts(directory)
  const root = await physicalDirectory(directory)
  const hash = createHash("sha256")
  const hardlinks = new Map<string, string>()
  const seen = new Set<string>()
  async function visit(location: string, stat: BigIntStats, parts: string[], copyTo?: string) {
    if (stat.dev !== device) throw new Error(`OPM tree crosses a filesystem boundary: ${location}`)
    if (parts.length) hash.update(JSON.stringify([parts, signature(stat)]))
    if (stat.isDirectory()) {
      if (seen.has(id(stat))) throw new Error(`OPM tree contains a directory alias: ${location}`)
      seen.add(id(stat))
      if (signature(stat) !== signature(await physicalDirectory(location))) throw changed(location)
      if (copyTo) await mkdir(copyTo, { mode: 0o700 })
      const names = await readdir(location, { encoding: "buffer" })
      for (const name of names.sort(Buffer.compare).map((name) => decode.decode(name))) {
        const child = path.join(location, name)
        if (options.staged && name.toLowerCase() === ".git")
          throw new Error(`Unexpected Git metadata in fetched OPM tree: ${child}`)
        await visit(child, await lstat(child, { bigint: true }), [...parts, name], copyTo && path.join(copyTo, name))
      }
      if (copyTo) await chmod(copyTo, Number(stat.mode & 0o777n))
      if (signature(stat) !== signature(await lstat(location, { bigint: true }))) throw changed(location)
      return
    }
    if (stat.isSymbolicLink() && !options.staged) {
      const target = await readlink(location, { encoding: "buffer" })
      hash.update(JSON.stringify([...target]))
      if (copyTo) await symlink(decode.decode(target), copyTo)
      if (signature(stat) !== signature(await lstat(location, { bigint: true }))) throw changed(location)
      return
    }
    if (!stat.isFile() || (options.staged && stat.nlink !== 1n))
      throw new Error(`Unexpected OPM tree entry (expected a regular file or directory): ${location}`)
    if (!copyTo) return
    const existing = hardlinks.get(id(stat))
    if (existing) {
      await link(existing, copyTo)
      return
    }
    const file = await checkedFile(location, stat)
    try {
      await pipeline(file.createReadStream({ autoClose: false }), createWriteStream(copyTo, { flags: "wx", mode: 0o600 }))
      if (signature(stat) !== signature(await file.stat({ bigint: true }))) throw changed(location)
      await chmod(copyTo, Number(stat.mode & 0o777n))
      if (stat.nlink > 1n) hardlinks.set(id(stat), copyTo)
    } finally {
      await file.close()
    }
  }
  await visit(directory, root, [], options.copyTo)
  return { root, entries: hash.digest("hex") }
}

async function checkedFile(location: string, expected: BigIntStats) {
  const file = await open(location, openFile)
  const actual = await file.stat({ bigint: true }).catch(async (cause: unknown) => {
    await file.close()
    throw cause
  })
  if (actual.isFile() && signature(actual) === signature(expected)) return file
  await file.close()
  throw changed(location)
}

async function scratchDirectory(parent: string, prefix: string, expected: BigIntStats, staging = false) {
  if (id(await physicalDirectory(parent)) !== id(expected)) throw changed(parent)
  const directory = await mkdtemp(path.join(parent, prefix))
  const created = await physicalDirectory(directory)
  const check = async () => {
    if (id(await physicalDirectory(parent)) !== id(expected) || id(await physicalDirectory(directory)) !== id(created))
      throw changed(directory)
  }
  const parked = path.join(directory, "previous")
  let retired: TreeIdentity | undefined
  return {
    path: directory,
    check,
    retirePrevious(previous: TreeIdentity) {
      retired = previous
    },
    async dispose() {
      await check()
      // After a failed rollback, preserve the displaced tree rather than deleting recovery data.
      if (staging && (await entry(parked))) {
        if (!retired) return
        if (!matches(retired, await inspectTree(parked, retired.root.dev))) throw changed(parked)
      }
      await rejectMounts(directory)
      await rm(directory, { recursive: true })
    },
  }
}

async function cleanupAfter(cause: unknown, dispose: () => Promise<void>): Promise<never> {
  await dispose().catch((cleanup: unknown) => {
    throw new AggregateError([cause, cleanup], `${String(cause)} Scratch cleanup also failed: ${String(cleanup)}`)
  })
  throw cause
}

async function ensureDirectory(location: string): Promise<BigIntStats> {
  const stat = await entry(location)
  if (stat) return physicalDirectory(location)
  await ensureDirectory(path.dirname(location))
  await mkdir(location, { mode: 0o700 })
  return physicalDirectory(location)
}

async function physicalDirectory(location: string) {
  const stat = await lstat(location, { bigint: true })
  if (!stat.isDirectory() || (await realpath(location)) !== location)
    throw new Error(`Expected a real directory, not a file or symlink: ${location}`)
  return stat
}

async function rejectMounts(directory: string) {
  if (process.platform !== "linux") return
  // A same-device bind mount is not a symlink and can hide a tree from another location.
  const mounts = await readFile("/proc/self/mountinfo", "utf8")
  for (const line of mounts.trimEnd().split("\n")) {
    const mount = line.split(" ", 6)[4]?.replace(/\\([0-7]{3})/g, (_, value: string) =>
      String.fromCharCode(Number.parseInt(value, 8)),
    )
    if (mount === directory || mount?.startsWith(directory + path.sep))
      throw new Error(`OPM tree contains a mount point: ${mount}`)
  }
}

function entry(location: string) {
  return lstat(location, { bigint: true }).catch((cause: unknown) => {
    if (errorCode(cause) !== "ENOENT") throw cause
  })
}

function errorCode(cause: unknown) {
  return cause instanceof Error && "code" in cause ? cause.code : undefined
}

function id(stat: BigIntStats) {
  return `${stat.dev}:${stat.ino}`
}

function signature(stat: BigIntStats, moved = false) {
  return [id(stat), stat.mode, stat.uid, stat.gid, stat.size, stat.nlink, stat.mtimeNs, moved ? 0n : stat.ctimeNs].join(":")
}

function matches(expected?: TreeIdentity, actual?: TreeIdentity, moved = false) {
  if (!expected || !actual) return expected === actual
  return expected.entries === actual.entries && signature(expected.root, moved) === signature(actual.root, moved)
}

function changed(location: string) {
  return new Error(`OPM install path changed; refusing to replace it: ${location}`)
}
