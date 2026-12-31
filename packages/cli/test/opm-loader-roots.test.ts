import { expect, test } from "bun:test"
import { Hash } from "@opencode/util/hash"
import fs from "node:fs/promises"
import path from "node:path"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { discoverLoaderRoots } from "../src/services/opm-loader-roots"

const flag = (enabled: boolean) => JSON.stringify({ experimental: { project_overlay: enabled } })

test("orders user, ancestors beyond the VCS root, nearest project and system; excludes direct and compat roots", async () => {
  await using temp = await tmpdir()
  const user = path.join(temp.path, "user")
  const system = path.join(temp.path, "system")
  const work = path.join(temp.path, "work")
  const repo = path.join(work, "git")
  const start = path.join(repo, "sub")
  const outer = path.join(work, ".opencode")
  const inner = path.join(start, ".opencode")
  await Promise.all(
    [
      user,
      system,
      outer,
      inner,
      path.join(repo, ".git"),
      path.join(repo, ".claude", "opm"),
      path.join(repo, ".agents", "opm"),
      path.join(repo, "opm"),
      path.join(start, "child", ".opencode"),
      path.join(temp.path, "explicit", "opm"),
    ].map((dir) => fs.mkdir(dir, { recursive: true })),
  )
  await Bun.write(path.join(repo, "opencode.json"), flag(true))
  await Bun.write(path.join(temp.path, "explicit", "opencode.json"), flag(true))
  await Bun.write(path.join(repo, ".opencode"), "a file is not a root")
  expect(
    await discoverLoaderRoots(start, {
      cwd: temp.path,
      env: {
        HOME: temp.path,
        XDG_CONFIG_HOME: path.join(temp.path, "not-used"),
        OPENCODE_CONFIG_DIR: "user",
        OPENCODE_CONFIG: path.join("explicit", "opencode.json"),
      },
      system: "system",
    }),
  ).toEqual({
    directories: [user, outer, inner, system],
    sources: [
      { directory: user, source: "user" },
      { directory: outer, source: "project" },
      { directory: inner, source: "project" },
      { directory: system, source: "system" },
    ],
    overlay: { status: "excluded" },
  })
})

test("defaults to the XDG user root and honors both project-disable aliases and their nullish precedence", async () => {
  await using temp = await tmpdir()
  const user = path.join(temp.path, "xdg", "opencode")
  const start = path.join(temp.path, "project")
  const local = path.join(start, ".opencode")
  await Promise.all([user, local].map((dir) => fs.mkdir(dir, { recursive: true })))
  const env = { HOME: temp.path, XDG_CONFIG_HOME: path.dirname(user) }
  const roots = (overrides: NodeJS.ProcessEnv) =>
    discoverLoaderRoots(start, { env: { ...env, ...overrides }, system: false })
  expect((await roots({ OPENCODE_DISABLE_PROJECT_CONFIG: "TrUe" })).directories).toEqual([user])
  expect((await roots({ OPENCODE_CONFIG_PROJECT_DISABLE: "1" })).directories).toEqual([user])
  expect(
    (await roots({ OPENCODE_CONFIG_PROJECT_DISABLE: "", OPENCODE_DISABLE_PROJECT_CONFIG: "1" })).directories,
  ).toEqual([user, local])
})

test.skipIf(process.platform === "win32")(
  "uses resolved global exclusions and skips the walk from a user alias",
  async () => {
    // Windows symlink creation may require privileges unavailable to a test runner.
    await using temp = await tmpdir()
    const user = path.join(temp.path, "user")
    const parent = path.join(temp.path, "work")
    const start = path.join(parent, "sub")
    const local = path.join(start, ".opencode")
    const system = path.join(temp.path, "system")
    await Promise.all([user, system, local].map((dir) => fs.mkdir(dir, { recursive: true })))
    const alias = path.join(parent, ".opencode")
    await fs.symlink(user, alias)
    await fs.symlink(system, path.join(temp.path, ".opencode"))
    const env = { HOME: temp.path, OPENCODE_CONFIG_DIR: user }
    expect((await discoverLoaderRoots(start, { env, system })).directories).toEqual([user, local, system])
    expect((await discoverLoaderRoots(alias, { env, system })).directories).toEqual([user, system])
    expect(await discoverLoaderRoots(alias, { env, system: user })).toEqual({
      directories: [user],
      sources: [{ directory: user, source: "system" }],
      overlay: { status: "excluded" },
    })
  },
)

test("includes a present markerless overlay only if resolution is decisive; overlay contents do not enable it", async () => {
  await using temp = await tmpdir()
  const user = path.join(temp.path, "user")
  const start = path.join(temp.path, "work")
  const local = path.join(start, ".opencode")
  const system = path.join(temp.path, "system")
  const overlay = path.join(user, "project", Hash.fast(`directory:${start}`))
  await Promise.all([local, overlay, system].map((dir) => fs.mkdir(dir, { recursive: true })))
  await Bun.write(path.join(overlay, "opencode.jsonc"), flag(true))
  const env = { HOME: temp.path, OPENCODE_CONFIG_DIR: user }
  expect(await discoverLoaderRoots(start, { env, system, channel: "latest" })).toEqual({
    directories: [user, local, system],
    sources: [
      { directory: user, source: "user" },
      { directory: local, source: "project" },
      { directory: system, source: "system" },
    ],
    overlay: { status: "unresolved", reason: "external-config", path: overlay },
  })
  expect(
    await discoverLoaderRoots(start, { env: { ...env, OPENCODE_FLAGS: "all" }, system, channel: "latest" }),
  ).toEqual({
    directories: [user, local, overlay, system],
    sources: [
      { directory: user, source: "user" },
      { directory: local, source: "project" },
      { directory: overlay, source: "overlay" },
      { directory: system, source: "system" },
    ],
    overlay: { status: "included", path: overlay },
  })
  await Bun.write(path.join(local, "opencode.jsonc"), `// allowed\n${flag(true)}\n`)
  expect((await discoverLoaderRoots(start, { env, system, channel: "latest" })).directories).toEqual([
    user,
    local,
    overlay,
    system,
  ])
  await Bun.write(path.join(system, "opencode.json"), flag(false))
  expect((await discoverLoaderRoots(start, { env, system })).directories).toEqual([user, local, system])
})

test("retains direct, explicit, inline and substitution inputs solely for overlay eligibility", async () => {
  await using temp = await tmpdir()
  const user = path.join(temp.path, "user")
  const start = path.join(temp.path, "work")
  const overlay = path.join(user, "project", Hash.fast(`directory:${start}`))
  const env = { HOME: temp.path, OPENCODE_CONFIG_DIR: user, OPENCODE_CONFIG: "explicit.json", SETTING: "true" }
  await Promise.all([overlay, start].map((dir) => fs.mkdir(dir, { recursive: true })))
  await Bun.write(path.join(temp.path, "explicit.json"), flag(false))
  await Bun.write(path.join(start, "opencode.json"), '{"experimental":{"project_overlay":{env:SETTING}}}')
  await Bun.write(path.join(start, "switch.txt"), "false")
  const roots = (overrides: NodeJS.ProcessEnv = {}) =>
    discoverLoaderRoots(start, { cwd: temp.path, env: { ...env, ...overrides }, system: false, channel: "latest" })
  expect((await roots()).directories).toEqual([user, overlay])
  expect(
    (await roots({ OPENCODE_CONFIG_CONTENT: '{"experimental":{"project_overlay":{file:switch.txt}}}' })).directories,
  ).toEqual([user])
  expect((await roots({ OPENCODE_FLAGS: "all,-project_overlay" })).directories).toEqual([user])
  await Bun.write(path.join(start, "opencode.json"), "{broken")
  expect((await roots()).directories).toEqual([user])
})

test("surfaces unresolved native identity without consulting VCS and accepts an already-resolved ID", async () => {
  await using temp = await tmpdir()
  const user = path.join(temp.path, "user")
  const start = path.join(temp.path, "work")
  const overlay = path.join(user, "project", "known")
  await Promise.all([overlay, path.join(start, ".git")].map((dir) => fs.mkdir(dir, { recursive: true })))
  const env = { HOME: temp.path, OPENCODE_CONFIG_DIR: user, OPENCODE_FLAGS: "project_overlay" }
  expect(await discoverLoaderRoots(start, { env, system: false })).toEqual({
    directories: [user],
    sources: [{ directory: user, source: "user" }],
    overlay: { status: "unresolved", reason: "project-identity" },
  })
  expect((await discoverLoaderRoots(start, { env, system: false, projectID: "known" })).directories).toEqual([
    user,
    overlay,
  ])
  expect((await discoverLoaderRoots(start, { env, system: false, projectID: "global" })).overlay).toEqual({
    status: "excluded",
  })
  expect((await discoverLoaderRoots(start, { env, system: false, global: false })).directories).toEqual([])
})

test("rejects a missing or non-directory Location instead of returning an apparently complete inventory", async () => {
  await using temp = await tmpdir()
  const target = path.join(temp.path, "invalid")
  const options = { env: { HOME: temp.path }, system: false } as const
  await expect(discoverLoaderRoots(target, options)).rejects.toThrow("Not a directory")
  await Bun.write(target, "")
  await expect(discoverLoaderRoots(target, options)).rejects.toThrow("Not a directory")
})

test.skipIf(process.platform === "win32")("rejects a root probe failure rather than silently dropping it", async () => {
  // Windows symlink creation may require privileges unavailable to a test runner.
  await using temp = await tmpdir()
  const projectRoot = path.join(temp.path, ".opencode")
  await fs.symlink(projectRoot, projectRoot)
  await expect(discoverLoaderRoots(temp.path, { env: { HOME: temp.path }, system: false })).rejects.toThrow()
})
