import { expect, test } from "bun:test"
import { link, lstat, mkdir, readFile, readdir, readlink, realpath, rename, symlink, writeFile } from "node:fs/promises"
import path from "node:path"
import {
  backupInstallTarget,
  fetchInstallStage,
  publishInstallStage,
  validateInstallStage,
  verifyInstallTarget,
  type InstallSnapshot,
} from "../src/services/opm-loader-install-tree"
import { tmpdir } from "./fixture/tmpdir"

const valid = 'throw new Error("must not execute"); export async function bootstrap() {}'
// OPM is a Linux-only artifact; these tests also cover Linux filesystem guards.
const installTest = test.skipIf(process.platform !== "linux")

function fixture(snapshot: InstallSnapshot, text = valid) {
  return fetchInstallStage(snapshot, {
    async fetchTree(directory) {
      await mkdir(path.join(directory, ".git"), { recursive: true })
      await writeFile(path.join(directory, ".git", "config"), "not runtime files")
      await writeFile(path.join(directory, "loader.ts"), text)
    },
  })
}

async function existing(root: string) {
  const destination = path.join(root, "opm")
  await mkdir(destination)
  await writeFile(path.join(destination, "old"), Buffer.from([0x00, 0xff, 0x01]))
  return destination
}

installTest("installs the staged tree for a missing destination without a backup or evaluation", async () => {
  await using home = await tmpdir()
  const root = path.join(await realpath(home.path), "new", "opencode")
  const snapshot = await backupInstallTarget(root)
  expect(snapshot.backupPath).toBeUndefined()
  const stage = await fixture(snapshot)
  try {
    await publishInstallStage(snapshot, await validateInstallStage(stage))
  } finally {
    await stage.dispose()
  }
  expect(await readdir(root)).toEqual(["opm"])
  expect(await readdir(snapshot.destination)).toEqual(["loader.ts"])
  expect(await readFile(path.join(snapshot.destination, "loader.ts"), "utf8")).toBe(valid)
})

installTest("backs up bytes, literal symlinks and internal hard links outside discovery", async () => {
  await using home = await tmpdir()
  const root = await realpath(home.path)
  const destination = await existing(root)
  const outside = path.join(root, "other")
  await writeFile(outside, "unrelated")
  await symlink("../other", path.join(destination, "relative"))
  await symlink(path.join(root, "missing"), path.join(destination, "dangling"))
  await link(path.join(destination, "old"), path.join(destination, "alias"))
  const snapshot = await backupInstallTarget(root)
  const backup = snapshot.backupPath!
  expect(backup.startsWith(path.join(root, "opm-backups") + path.sep)).toBe(true)
  expect((await lstat(path.dirname(backup))).mode & 0o077).toBe(0)
  expect((await lstat(path.join(backup, "old"))).ino).toBe((await lstat(path.join(backup, "alias"))).ino)
  expect((await lstat(path.join(backup, "old"))).ino).not.toBe((await lstat(path.join(destination, "old"))).ino)
  expect(await readFile(path.join(backup, "old"))).toEqual(Buffer.from([0x00, 0xff, 0x01]))
  expect(await readlink(path.join(backup, "relative"))).toBe("../other")
  expect(await readlink(path.join(backup, "dangling"))).toBe(path.join(root, "missing"))
  expect((await backupInstallTarget(root)).backupPath).not.toBe(backup)

  const stage = await fixture(snapshot)
  try {
    await publishInstallStage(snapshot, await validateInstallStage(stage))
  } finally {
    await stage.dispose()
  }
  expect((await readdir(root)).sort()).toEqual(["opm", "opm-backups", "other"])
  expect(await readdir(destination)).toEqual(["loader.ts"])
  expect(await readFile(outside, "utf8")).toBe("unrelated")
  expect(await readFile(path.join(backup, "old"))).toEqual(Buffer.from([0x00, 0xff, 0x01]))
})

installTest.each([
  ["unrelated declaration and comment", "// export function bootstrap() {}\nconst bootstrap = () => {}"],
  ["type-only", "export type bootstrap = () => void"],
  ["ambient", "export declare function bootstrap(): void"],
  ["default", "export default function bootstrap() {}"],
  ["malformed", "export function bootstrap( ???"],
])("rejects %s loader without replacing the current tree", async (_label, text) => {
  await using home = await tmpdir()
  const root = await realpath(home.path)
  const destination = await existing(root)
  const snapshot = await backupInstallTarget(root)
  const stage = await fixture(snapshot, text)
  try {
    await expect(validateInstallStage(stage)).rejects.toThrow(/named bootstrap export|parsed as TypeScript/)
  } finally {
    await stage.dispose()
  }
  expect(await readdir(destination)).toEqual(["old"])
  expect((await readdir(root)).sort()).toEqual(["opm", "opm-backups"])
})

installTest("does not resolve a named re-export or evaluate its dependencies", async () => {
  await using home = await tmpdir()
  const snapshot = await backupInstallTarget(await realpath(home.path))
  const stage = await fixture(snapshot, `export { bootstrap } from "./missing.ts"`)
  try {
    await validateInstallStage(stage)
  } finally {
    await stage.dispose()
  }
})

installTest("cleans scratch after fetch failure and holds onto the independent backup", async () => {
  await using home = await tmpdir()
  const root = await realpath(home.path)
  const destination = await existing(root)
  const snapshot = await backupInstallTarget(root)
  await expect(
    fetchInstallStage(snapshot, {
      async fetchTree(directory) {
        await mkdir(directory)
        await writeFile(path.join(directory, "partial"), "")
        throw new Error("fetch failed")
      },
    }),
  ).rejects.toThrow("fetch failed")
  expect(await readdir(destination)).toEqual(["old"])
  expect((await readdir(root)).sort()).toEqual(["opm", "opm-backups"])
  expect(await readdir(snapshot.backupPath!)).toEqual(["old"])
})

installTest("rejects an unexpected destination file, symlink or aliased config root", async () => {
  await using home = await tmpdir()
  const root = await realpath(home.path)
  const destination = path.join(root, "opm")
  await writeFile(destination, "unrelated")
  await expect(backupInstallTarget(root)).rejects.toThrow(/real directory/)
  expect(await readFile(destination, "utf8")).toBe("unrelated")
  const linkedRoot = path.join(root, "alias")
  await symlink(root, linkedRoot)
  await expect(backupInstallTarget(linkedRoot)).rejects.toThrow(/symlink/)
  await expect(backupInstallTarget(path.join(linkedRoot, "missing"))).rejects.toThrow(/symlink/)
  await rename(destination, path.join(root, "unrelated"))
  await symlink(path.join(root, "unrelated"), destination)
  await expect(backupInstallTarget(root)).rejects.toThrow(/symlink/)
  expect(await readlink(destination)).toBe(path.join(root, "unrelated"))
})

installTest("rejects missing, hard-linked and symbolic-link entrypoints", async () => {
  await using home = await tmpdir()
  const root = await realpath(home.path)
  const snapshot = await backupInstallTarget(root)
  const target = path.join(root, "other.ts")
  await writeFile(target, valid)
  for (const type of ["missing", "hard-link", "symlink"]) {
    const stage = await fetchInstallStage(snapshot, {
      async fetchTree(directory) {
        await mkdir(directory)
        const loader = path.join(directory, "loader.ts")
        if (type === "hard-link") await link(target, loader)
        if (type === "symlink") await symlink(target, loader)
      },
    })
    try {
      await expect(validateInstallStage(stage)).rejects.toThrow(/loader.ts/)
    } finally {
      await stage.dispose()
    }
  }
})

installTest("rejects observable destination and validated-stage changes", async () => {
  await using home = await tmpdir()
  const root = await realpath(home.path)
  const missing = await backupInstallTarget(root)
  const destination = await existing(root)
  await expect(verifyInstallTarget(missing)).rejects.toThrow(/changed/)
  const snapshot = await backupInstallTarget(root)
  const stage = await fixture(snapshot)
  try {
    const validated = await validateInstallStage(stage)
    const old = path.join(destination, "old")
    await writeFile(old, Buffer.from([0x00, 0xfe, 0x01]))
    await expect(publishInstallStage(snapshot, validated)).rejects.toThrow(/changed/)
    const newer = await backupInstallTarget(root)
    await writeFile(path.join(stage.directory, "loader.ts"), "export const bootstrap = 1")
    await expect(publishInstallStage(newer, validated)).rejects.toThrow(/changed/)
    expect(await readFile(old)).toEqual(Buffer.from([0x00, 0xfe, 0x01]))
  } finally {
    await stage.dispose()
  }
})

installTest.each([false, true])("handles a publish rename failure (concurrent replacement: %s)", async (replacement) => {
  await using home = await tmpdir()
  const root = await realpath(home.path)
  const destination = await existing(root)
  const snapshot = await backupInstallTarget(root)
  const stage = await fixture(snapshot)
  try {
    const validated = await validateInstallStage(stage)
    await expect(
      publishInstallStage(snapshot, validated, {
        async renameTree(from, to) {
          if (from === stage.directory) {
            if (replacement) await writeFile(destination, "unrelated replacement")
            throw new Error("publish rename failed")
          }
          await rename(from, to)
        },
      }),
    ).rejects.toThrow(replacement ? /Could not publish or restore/ : /publish rename failed/)
  } finally {
    await stage.dispose()
  }
  expect(await readFile(path.join(snapshot.backupPath!, "old"))).toEqual(Buffer.from([0x00, 0xff, 0x01]))
  if (replacement) {
    expect(await readFile(destination, "utf8")).toBe("unrelated replacement")
    expect(await readdir(path.join(stage.scratch, "previous"))).toEqual(["old"])
    return
  }
  expect(await readdir(destination)).toEqual(["old"])
  expect((await readdir(root)).sort()).toEqual(["opm", "opm-backups"])
})
