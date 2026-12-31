import { createHash } from "node:crypto"
import { constants } from "node:fs"
import { lstat, open, readdir, readlink, stat } from "node:fs/promises"
import path from "node:path"

export type OpmLoaderCopy = {
  extensionRoot: string
  path: string
}

export type OpmLoaderGroup = {
  fingerprint: string
  copies: OpmLoaderCopy[]
  representative: OpmLoaderCopy
}

export type OpmLoaderIssue = OpmLoaderCopy & {
  reason: "extension-root-not-directory" | "loader-not-directory" | "loader-symlink" | "scan-failed"
  code?: string
}

export type OpmLoaderInventory =
  | { kind: "missing"; groups: [] }
  | { kind: "single"; groups: OpmLoaderGroup[]; selected: OpmLoaderCopy }
  | { kind: "multiple"; groups: OpmLoaderGroup[] }
  | { kind: "incomplete"; groups: OpmLoaderGroup[]; issues: OpmLoaderIssue[] }

/** Inventory only: a readable tree is not evidence of a valid loader ABI. */
export async function scanOpmLoaderInventory(extensionRoots: readonly string[]): Promise<OpmLoaderInventory> {
  const byFingerprint = new Map<string, OpmLoaderGroup>()
  const issues: OpmLoaderIssue[] = []
  for (const extensionRoot of extensionRoots) {
    const root = path.resolve(extensionRoot)
    const copy = { extensionRoot: root, path: path.join(root, "opm") }
    const candidate = await scanCandidate(copy)
    if (!candidate) continue
    if ("reason" in candidate) {
      issues.push(candidate)
      continue
    }
    const fingerprint = candidate.fingerprint
    const group = byFingerprint.get(fingerprint)
    if (group) {
      group.copies.push(copy)
      group.representative = copy
      continue
    }
    byFingerprint.set(fingerprint, { fingerprint, copies: [copy], representative: copy })
  }
  const groups = [...byFingerprint.values()]
  if (issues.length) return { kind: "incomplete", groups, issues }
  if (groups.length > 1) return { kind: "multiple", groups }
  if (groups[0]) return { kind: "single", groups, selected: groups[0].representative }
  return { kind: "missing", groups: [] }
}

async function scanCandidate(copy: OpmLoaderCopy): Promise<OpmLoaderIssue | { fingerprint: string } | undefined> {
  try {
    const entry = await entryIfPresent(copy.extensionRoot)
    if (!entry) return
    const root = entry.isSymbolicLink() ? await stat(copy.extensionRoot) : entry
    if (!root.isDirectory()) return { ...copy, reason: "extension-root-not-directory" }

    const loader = await entryIfPresent(copy.path)
    if (!loader) return
    if (loader.isSymbolicLink()) return { ...copy, reason: "loader-symlink" }
    if (!loader.isDirectory()) return { ...copy, reason: "loader-not-directory" }
    return { fingerprint: (await digestDirectory(Buffer.from(copy.path))).toString("hex") }
  } catch (cause) {
    const code = errorCode(cause)
    return { ...copy, reason: "scan-failed", ...(code ? { code } : {}) }
  }
}

function errorCode(cause: unknown) {
  return cause instanceof Error && "code" in cause && typeof cause.code === "string" ? cause.code : undefined
}

function entryIfPresent(location: string) {
  return lstat(location).catch((cause: unknown) => {
    if (errorCode(cause) !== "ENOENT") throw cause
  })
}

async function digestDirectory(directory: Buffer): Promise<Buffer> {
  const hash = createHash("sha256")
  const names = await readdir(directory, { encoding: "buffer" })
  for (const name of names.sort(Buffer.compare)) {
    if (name.equals(Buffer.from(".git"))) continue
    const location = Buffer.concat([directory, Buffer.from(path.sep), name])
    const entry = await lstat(location)
    // Each record is type + byte count + ':' + literal name + fixed-size child digest.
    if (entry.isDirectory()) {
      hash.update(`d${name.length}:`).update(name).update(await digestDirectory(location))
      continue
    }
    if (entry.isSymbolicLink()) {
      const target = await readlink(location, { encoding: "buffer" })
      hash.update(`l${name.length}:`).update(name).update(createHash("sha256").update(target).digest())
      continue
    }
    if (!entry.isFile()) throw new Error("Unsupported loader entry")
    hash.update(`f${name.length}:`).update(name).update(await digestFile(location))
  }
  return hash.digest()
}

async function digestFile(location: Buffer) {
  const handle = await open(location, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    if (!(await handle.stat()).isFile()) throw new Error("Unsupported loader entry")
    const hash = createHash("sha256")
    for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk)
    return hash.digest()
  } finally {
    await handle.close()
  }
}
