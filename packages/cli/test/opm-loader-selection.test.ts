import { expect, test } from "bun:test"
import { link, mkdir, symlink } from "node:fs/promises"
import path from "node:path"
import { OpmLoaderSelection } from "../src/services/opm-loader-selection"
import { tmpdir } from "./fixture/tmpdir"

const inert = 'throw new Error("discovery must not execute this file")'

async function setup() {
  const temp = await tmpdir()
  const user = path.join(temp.path, "user")
  const project = path.join(temp.path, "project")
  const local = path.join(project, ".opencode")
  const system = path.join(temp.path, "system")
  await Promise.all([user, local, system].map((directory) => mkdir(directory, { recursive: true })))
  return {
    [Symbol.asyncDispose]: () => temp[Symbol.asyncDispose](),
    user,
    local,
    system,
    discover: () =>
      OpmLoaderSelection.discover(project, {
        env: { HOME: temp.path, OPENCODE_CONFIG_DIR: user, OPENCODE_FLAGS: "project_overlay" },
        system,
      }),
  }
}

test("discovery retains identical copies but prefers trusted provenance", async () => {
  await using f = await setup()
  await Promise.all([f.user, f.local].map((root) => Bun.write(path.join(root, "opm", "loader.ts"), inert)))
  const scan = await f.discover()
  if (scan.kind !== "found") throw new Error(JSON.stringify(scan))
  expect(scan.groups).toHaveLength(1)
  expect(scan.groups[0].copies.map((copy) => [copy.directory, copy.source])).toEqual([
    [path.join(f.user, "opm"), "user"],
    [path.join(f.local, "opm"), "project"],
  ])
  expect(scan.groups[0].representative).toBe(scan.groups[0].copies[0])

  await Bun.write(path.join(f.system, "opm", "loader.ts"), inert)
  const updated = await f.discover()
  if (updated.kind !== "found") throw new Error(JSON.stringify(updated))
  expect(updated.groups[0].copies).toHaveLength(3)
  expect(updated.groups[0].representative.source).toBe("system")
})

test("distinct groups remain separate; only an exact recorded fingerprint disambiguates warm reuse", async () => {
  await using f = await setup()
  await Bun.write(path.join(f.user, "opm", "loader.ts"), "not valid TypeScript")
  await Bun.write(path.join(f.local, "opm", "loader.ts"), inert)
  const scan = await f.discover()
  if (scan.kind !== "found") throw new Error(JSON.stringify(scan))
  expect(scan.groups.map((group) => group.representative.source)).toEqual(["user", "project"])
  expect(OpmLoaderSelection.match(scan, undefined)).toBeUndefined()
  expect(OpmLoaderSelection.match(scan, "f".repeat(64))).toBeUndefined()
  expect(OpmLoaderSelection.match(scan, scan.groups[1].fingerprint)).toBe(scan.groups[1].representative)
})

test("missing, incomplete structure and unresolved overlay are not selectable", async () => {
  await using f = await setup()
  expect(await f.discover()).toEqual({
    kind: "missing",
    searched: [f.user, f.local, f.system].map((root) => path.join(root, "opm")),
  })
  await Bun.write(path.join(f.user, "opm", "loader.ts"), inert)
  await Bun.write(path.join(f.local, "opm", "helper.ts"), inert)
  const scan = await f.discover()
  if (scan.kind !== "incomplete") throw new Error(JSON.stringify(scan))
  expect(scan.groups).toHaveLength(1)
  expect(scan.problems).toEqual([
    {
      path: path.join(f.local, "opm", "loader.ts"),
      reason: "Expected a readable, regular, unlinked loader.ts entrypoint.",
    },
  ])
  expect(OpmLoaderSelection.match(scan, scan.groups[0].fingerprint)).toBeUndefined()

  await mkdir(path.join(f.user, "project"))
  await mkdir(path.join(path.dirname(f.local), ".git"))
  const unresolved = await f.discover()
  if (unresolved.kind !== "incomplete") throw new Error(JSON.stringify(unresolved))
  expect(unresolved.problems.some((problem) => problem.reason.includes("resolved project identity"))).toBe(true)
})

// Windows symlinks can require privileges unavailable to test runners.
test.skipIf(process.platform === "win32")("symbolic and hard-linked entrypoints are unusable", async () => {
  await using f = await setup()
  const target = path.join(f.user, "target.ts")
  await Bun.write(target, inert)
  await Promise.all([f.user, f.local].map((root) => mkdir(path.join(root, "opm"))))
  await symlink(target, path.join(f.user, "opm", "loader.ts"))
  await link(target, path.join(f.local, "opm", "loader.ts"))
  const scan = await f.discover()
  if (scan.kind !== "incomplete") throw new Error(JSON.stringify(scan))
  expect(scan.groups).toEqual([])
  expect(scan.problems.map((problem) => problem.path)).toEqual(
    [f.user, f.local].map((root) => path.join(root, "opm", "loader.ts")),
  )
})
