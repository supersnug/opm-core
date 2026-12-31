import { expect, test } from "bun:test"
import { mkdir, symlink, utimes, writeFile } from "node:fs/promises"
import path from "node:path"
import { scanOpmLoaderInventory } from "../src/services/opm-loader-inventory"
import { tmpdir } from "./fixture/tmpdir"

test("reports missing when no supplied extension root contains an opm directory", async () => {
  await using home = await tmpdir()
  const existing = path.join(home.path, "existing")
  await mkdir(existing)
  expect(await scanOpmLoaderInventory([path.join(home.path, "missing"), existing])).toEqual({
    kind: "missing",
    groups: [],
  })
})

test("reports identical copies separately and selects the highest-precedence representative", async () => {
  await using home = await tmpdir()
  const low = path.join(home.path, "z")
  const high = path.join(home.path, "a")
  for (const root of [low, high]) {
    const loader = path.join(root, "opm")
    await mkdir(loader, { recursive: true })
    await writeFile(path.join(loader, "entry.ts"), "export @ broken syntax")
  }
  const result = await scanOpmLoaderInventory([low, high])
  expect(result).toMatchObject({ kind: "single", selected: { path: path.join(high, "opm") } })
  expect(result.groups).toEqual([
    {
      fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
      copies: [
        { path: path.join(low, "opm"), extensionRoot: low },
        { path: path.join(high, "opm"), extensionRoot: high },
      ],
      representative: { path: path.join(high, "opm"), extensionRoot: high },
    },
  ])
})

test("a same-size binary byte change creates a separate group without a selection", async () => {
  await using home = await tmpdir()
  const roots = ["z", "a", "q"].map((name) => path.join(home.path, name))
  for (const root of roots) {
    const loader = path.join(root, "opm")
    await mkdir(loader, { recursive: true })
    await writeFile(path.join(loader, "entry.bin"), Buffer.from([0xff, 0x00, root === roots[1] ? 0xfe : 0xfd]))
  }
  const result = await scanOpmLoaderInventory(roots)
  expect(result.kind).toBe("multiple")
  expect(result).not.toHaveProperty("selected")
  expect(result.groups.map((group) => group.copies.map((copy) => copy.extensionRoot))).toEqual([
    [roots[0], roots[2]],
    [roots[1]],
  ])
})

test("a non-directory opm candidate makes the inventory incomplete even with a healthy copy", async () => {
  await using home = await tmpdir()
  const low = path.join(home.path, "low")
  const high = path.join(home.path, "high")
  await mkdir(low)
  await writeFile(path.join(low, "opm"), "not a directory")
  await mkdir(path.join(high, "opm"), { recursive: true })
  await writeFile(path.join(high, "opm", "entry"), "healthy")

  const result = await scanOpmLoaderInventory([low, high])
  expect(result).toMatchObject({
    kind: "incomplete",
    issues: [{ extensionRoot: low, path: path.join(low, "opm"), reason: "loader-not-directory" }],
    groups: [{ representative: { path: path.join(high, "opm") } }],
  })
  expect(result).not.toHaveProperty("selected")
})

test("tree identity ignores creation order, timestamps, and nested .git metadata", async () => {
  await using home = await tmpdir()
  const left = path.join(home.path, "left", "opm")
  const right = path.join(home.path, "right", "opm")
  await mkdir(path.join(left, "nested", ".git"), { recursive: true })
  await mkdir(path.join(right, "nested"), { recursive: true })
  await writeFile(path.join(left, "a"), "a")
  await writeFile(path.join(left, "nested", "z"), "z")
  await writeFile(path.join(right, "nested", "z"), "z")
  await writeFile(path.join(right, "a"), "a")
  await writeFile(path.join(left, "nested", ".git", "config"), "private Git config")
  await writeFile(path.join(right, ".git"), "gitdir: nowhere")
  await utimes(path.join(right, "a"), new Date(1_000), new Date(1_000))

  expect((await scanOpmLoaderInventory([path.dirname(left), path.dirname(right)])).kind).toBe("single")
})

test("same file bytes at different relative paths and empty directory entries affect identity", async () => {
  await using home = await tmpdir()
  const roots = ["left", "right", "extra"].map((name) => path.join(home.path, name))
  for (const root of roots) {
    await mkdir(path.join(root, "opm"), { recursive: true })
    await writeFile(path.join(root, "opm", root === roots[1] ? "b" : "a"), "")
  }
  await mkdir(path.join(roots[2], "opm", "b"))
  expect((await scanOpmLoaderInventory(roots)).groups).toHaveLength(3)
})

// Windows symlink creation can require privileges not available to the test runner.
test.skipIf(process.platform === "win32")("hashes literal internal symlink targets without reading them", async () => {
  await using home = await tmpdir()
  const roots = ["left", "right", "extra"].map((name) => path.join(home.path, name))
  for (const root of roots) {
    await mkdir(path.join(root, "opm"), { recursive: true })
    await symlink(root === roots[2] ? ".././target" : "../target", path.join(root, "opm", "entry"))
  }
  // Left target is absent, right is outside opm, and extra spells that location differently.
  await writeFile(path.join(roots[1], "target"), "outside one tree")
  await writeFile(path.join(roots[2], "target"), "outside one tree")
  const result = await scanOpmLoaderInventory(roots)
  expect(result.kind).toBe("multiple")
  expect(result.groups.map((group) => group.copies.map((copy) => copy.extensionRoot))).toEqual([
    [roots[0], roots[1]],
    [roots[2]],
  ])
})

// Windows symlink creation can require privileges not available to the test runner.
test.skipIf(process.platform === "win32")("preserves extension-root aliases but rejects an opm symlink", async () => {
  await using home = await tmpdir()
  const original = path.join(home.path, "original")
  const alias = path.join(home.path, "alias")
  const wrapper = path.join(home.path, "wrapper")
  await mkdir(path.join(original, "opm"), { recursive: true })
  await writeFile(path.join(original, "opm", "test"), "content")
  await symlink(original, alias, "dir")
  await mkdir(wrapper)
  await symlink(path.join(original, "opm"), path.join(wrapper, "opm"), "dir")

  const aliased = await scanOpmLoaderInventory([original, alias])
  expect(aliased).toMatchObject({
    kind: "single",
    selected: { path: path.join(alias, "opm") },
    groups: [{ copies: [{ extensionRoot: original }, { extensionRoot: alias }] }],
  })
  expect(await scanOpmLoaderInventory([original, wrapper])).toMatchObject({
    kind: "incomplete",
    issues: [{ extensionRoot: wrapper, path: path.join(wrapper, "opm"), reason: "loader-symlink" }],
  })
})

// Windows symlink creation can require privileges not available to the test runner.
test.skipIf(process.platform === "win32")("a visible dangling extension-root alias is not missing", async () => {
  await using home = await tmpdir()
  const alias = path.join(home.path, "alias")
  await symlink(path.join(home.path, "gone"), alias, "dir")
  expect(await scanOpmLoaderInventory([alias])).toEqual({
    kind: "incomplete",
    groups: [],
    issues: [{ extensionRoot: alias, path: path.join(alias, "opm"), reason: "scan-failed", code: "ENOENT" }],
  })
})

// Windows filenames do not expose the same raw POSIX byte namespace.
test.skipIf(process.platform === "win32")("distinct non-UTF-8 filenames do not collapse into a replacement character", async () => {
  await using home = await tmpdir()
  const roots = ["left", "right"].map((name) => path.join(home.path, name))
  for (const [index, root] of roots.entries()) {
    const loader = path.join(root, "opm")
    await mkdir(loader, { recursive: true })
    await writeFile(Buffer.concat([Buffer.from(loader + path.sep), Buffer.from([0xfe + index])]), "same bytes")
  }
  expect((await scanOpmLoaderInventory(roots)).kind).toBe("multiple")
})
