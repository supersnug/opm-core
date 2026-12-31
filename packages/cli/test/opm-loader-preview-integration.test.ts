import { expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { isolatedEnv } from "./fixture/environment"

const cli = path.resolve(import.meta.dir, "..")

async function preview(base: string, args: string[] = [base]) {
  const child = Bun.spawn([process.execPath, "--no-env-file", "script/opm-loader-preview.ts", ...args], {
    cwd: cli,
    env: isolatedEnv(base, {
      OPENCODE_CONFIG_DIR: path.join(base, "ambient-config"),
      OPENCODE_CONFIG_PROJECT_DISABLE: "true",
    }),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 10_000,
    killSignal: "SIGKILL",
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { stdout, stderr, code }
}

test("reports the candidate paths checked for a missing loader without opening the TUI", async () => {
  await using fixture = await tmpdir("opm-preview-")
  const root = path.join(fixture.path, "project", ".opencode")
  await fs.mkdir(root, { recursive: true })
  await fs.mkdir(path.join(fixture.path, "ambient-config", "opm"), { recursive: true })
  const result = await preview(fixture.path)
  expect(result.stderr).toBe("")
  expect(result.code).toBe(0)
  expect(result.stdout).toContain("No OPM loader found")
  expect(result.stdout).toContain(path.join(root, "opm"))
  expect(result.stdout).not.toContain("ambient-config")
  expect(result.stdout).not.toContain("\x1b")
})

test("selects the lone candidate for preview without evaluating its entrypoint", async () => {
  await using fixture = await tmpdir("opm-preview-")
  const loader = path.join(fixture.path, "project", ".opencode", "opm")
  const marker = path.join(fixture.path, "loader-executed")
  await fs.mkdir(loader, { recursive: true })
  await Bun.write(
    path.join(loader, "index.ts"),
    `await Bun.write(${JSON.stringify(marker)}, "executed"); throw new Error("Executed candidate")`,
  )
  await Bun.write(path.join(loader, "package.json"), '{"main":"./index.ts"}')
  const result = await preview(fixture.path)
  expect(result.stderr).toBe("")
  expect(result.code).toBe(0)
  expect(result.stdout).toBe(`Selected group 1 of 1 (preview only)\n  Representative: ${loader}\n`)
  expect(await Bun.file(marker).exists()).toBe(false)
})

test("uses the highest precedence copy of an identical loader and reports the other locations", async () => {
  await using fixture = await tmpdir("opm-preview-")
  const user = path.join(fixture.path, "user", "opm")
  const project = path.join(fixture.path, "project", ".opencode", "opm")
  const system = path.join(fixture.path, "system", "opm")
  for (const loader of [user, project, system]) await Bun.write(path.join(loader, "index.ts"), "fixture\n")
  const result = await preview(fixture.path)
  expect(result.stderr).toBe("")
  expect(result.code).toBe(0)
  expect(result.stdout).toBe(
    `Selected group 1 of 1 (preview only)\n  Representative: ${system}\n  Identical location: ${user}\n  Identical location: ${project}\n`,
  )
})

test("keeps distinct groups in discovery order without choosing on piped input", async () => {
  await using fixture = await tmpdir("opm-preview-")
  const base = fixture.path
  await fs.cp(path.join(import.meta.dir, "fixture", "opm-loader-preview-choices"), base, { recursive: true })
  const result = await preview(base)
  expect(result.stderr).toBe("")
  expect(result.code).toBe(0)
  expect(result.stdout).toContain("No loader was selected; use --visual to preview a choice.")
  expect(result.stdout).toContain(
    `Group 1:\n  Representative: ${path.join(base, "user", "opm")}\nGroup 2:\n  Representative: ${path.join(base, "project", ".opencode", "opm")}`,
  )
})

test("a problem scanning one loader prevents selection of a known candidate", async () => {
  await using fixture = await tmpdir("opm-preview-")
  const valid = path.join(fixture.path, "user", "opm")
  const invalid = path.join(fixture.path, "project", ".opencode", "opm")
  await Bun.write(path.join(valid, "index.ts"), "fixture\n")
  await Bun.write(invalid, "not a directory\n")
  const result = await preview(fixture.path)
  expect(result.stderr).toBe("")
  expect(result.code).toBe(0)
  expect(result.stdout).toBe(
    `OPM loader scan incomplete. No loader was selected.\n  ${invalid}: loader-not-directory\nKnown group 1:\n  Representative: ${valid}\n`,
  )
})

test("unresolved personal overlay prevents selection even when the known scan is complete", async () => {
  await using fixture = await tmpdir("opm-preview-")
  const valid = path.join(fixture.path, "project", ".opencode", "opm")
  const overlays = path.join(fixture.path, "user", "project")
  await Bun.write(path.join(valid, "index.ts"), "fixture\n")
  await Promise.all([fs.mkdir(path.join(fixture.path, "project", ".git")), fs.mkdir(overlays, { recursive: true })])
  const result = await preview(fixture.path)
  expect(result.stderr).toBe("")
  expect(result.code).toBe(0)
  expect(result.stdout).toBe(
    `OPM loader scan incomplete. No loader was selected.\n  ${overlays}: personal overlay unresolved (project-identity)\nKnown group 1:\n  Representative: ${valid}\n`,
  )
})

test("reports discovery failure as incomplete rather than missing", async () => {
  await using fixture = await tmpdir("opm-preview-")
  const result = await preview(fixture.path)
  expect(result.stderr).toBe("")
  expect(result.code).toBe(0)
  expect(result.stdout).toBe(
    `OPM loader scan incomplete. No loader was selected.\n  ${path.join(fixture.path, "project")}: root discovery failed\n`,
  )
})

test("requires an explicit directory instead of scanning the launch environment", async () => {
  await using fixture = await tmpdir("opm-preview-")
  const result = await preview(fixture.path, [])
  expect(result.stderr).toContain("Pass an explicit fixture directory")
  expect(result.code).toBe(1)
  expect(result.stdout).toBe("")
})

test("rejects explicit visual mode on pipes before rendering", async () => {
  await using fixture = await tmpdir("opm-preview-")
  const result = await preview(fixture.path, ["--visual", fixture.path])
  expect(result.stderr).toContain("--visual needs interactive stdin and stdout.")
  expect(result.code).toBe(1)
  expect(result.stdout).toBe("")
})

// Bun.Terminal only supports a real PTY on Unix.
test.skipIf(process.platform === "win32")("scrolls and selects discovered paths before closing", async () => {
  await using fixture = await tmpdir("opm-picker-")
  const levels = Array.from({ length: 11 }, (_, index) => `level-${String(index).padStart(2, "0")}`)
  const base = path.join(fixture.path, ...levels)
  const paths = [
    ...levels.map((_, index) => path.join(fixture.path, ...levels.slice(0, index + 1), ".opencode", "opm")),
    path.join(base, "project", ".opencode", "opm"),
  ]
  await Promise.all(paths.map((candidate, index) => Bun.write(path.join(candidate, "payload.txt"), String(index))))
  const penultimate = paths[paths.length - 2]
  const last = paths[paths.length - 1]
  const down = "\x1b[B"
  const up = "\x1b[A"
  const enter = "\r"
  const escape = "\x1b"
  const steps = [
    ...paths.slice(0, -1).map((candidate) => [candidate, down]),
    [last, enter],
    ["Done", escape],
    [last, up],
    [penultimate, escape],
  ]
  const frames: { text: string; focus: string }[] = []
  let output = ""
  let buffer = ""
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      "--preload",
      "./test/fixture/opm-loader-picker-frames.ts",
      "script/opm-loader-preview.ts",
      "--visual",
      base,
    ],
    {
      cwd: cli,
      env: isolatedEnv(fixture.path, { TERM: "xterm-256color", COLORTERM: "truecolor", NO_COLOR: undefined }),
      terminal: {
        cols: 64,
        rows: 18,
        data(terminal, bytes) {
          const chunk = bytes.toString()
          output += chunk
          buffer += chunk
          let consumed = 0
          for (const match of buffer.matchAll(/\x1b\]777;opm-picker-frame:([A-Za-z0-9+/=]+)\x07/g)) {
            consumed = match.index + match[0].length
            const next = steps[frames.length]
            if (!next) break
            const frame = JSON.parse(Buffer.from(match[1], "base64").toString())
            if (next[0] !== frame.focus) continue
            frames.push(frame)
            terminal.write(next[1])
            break
          }
          buffer = buffer.slice(consumed)
        },
      },
      timeout: 10_000,
      killSignal: "SIGKILL",
    },
  )
  try {
    const code = await child.exited
    expect(
      frames.map((frame) => frame.focus),
      output.slice(-2500),
    ).toEqual(steps.map(([focus]) => focus))
    expect(code).toBe(0)
    expect(frames[0].text).toContain("Multiple OPM loaders found")
    expect(frames[0].text).not.toContain("level-10")
    const confirmed = frames[paths.length].text.replace(/\s/g, "")
    expect(confirmed).toContain("Selectedgroup12of12")
    expect(confirmed).toContain(`Representative:${last.replace(/\s/g, "")}`)
    expect(frames[paths.length + 1].text).toContain("Multiple OPM loaders found")
    expect(output).toContain("\x1b[?1049h")
    expect(output).toContain("\x1b[?1049l")
  } finally {
    child.terminal?.close()
  }
})
