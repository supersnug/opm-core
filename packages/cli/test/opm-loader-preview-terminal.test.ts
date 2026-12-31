import { expect, test } from "bun:test"
import type { DisplayData } from "../src/services/opm-loader-preview"
import { isolatedEnv } from "./fixture/environment"
import { tmpdir } from "./fixture/tmpdir"

const preview = `import { show } from "./src/services/opm-loader-preview"`
type Frame = { text: string; focus: string }
const focused = (label: string) => (frame: Frame) => frame.focus === label
const enter = "\r"
const right = "\x1b[C"
const down = "\x1b[B"
const up = "\x1b[A"
const pageDown = "\x1b[6~"
const escape = "\x1b"
const found = {
  kind: "found",
  groups: [
    { id: "user", representative: "/user/opm", duplicates: [] },
    { id: "system", representative: "/system/opm", duplicates: ["/project/opm"] },
  ],
} as const satisfies DisplayData

test("piped input cannot operate the preview", async () => {
  await using home = await tmpdir()
  const child = Bun.spawn([process.execPath, "-e", `${preview}; await show(${JSON.stringify(found)})`], {
    env: isolatedEnv(home.path),
    stdin: new Blob([right + enter]),
    stdout: "pipe",
    stderr: "pipe",
  })
  expect(await new Response(child.stderr).text()).toContain("requires an interactive terminal")
  expect(await child.exited).not.toBe(0)
  expect(await new Response(child.stdout).text()).toBe("")
})

// Bun.Terminal provides a real PTY only on Unix. The child imports the preview only.
test.skipIf(process.platform === "win32")(
  "shows the selected group before returning it and restores the terminal",
  async () => {
    const result = await runPreview(found, [
      [focused("/user/opm"), down + enter],
      [focused("/system/opm"), enter + enter],
      [focused("Done"), escape],
      [focused("/system/opm"), up],
      [focused("/user/opm"), "\x1b[1;1:2B" + down],
      [focused("/system/opm"), enter],
      [focused("Done"), enter],
    ])
    expect(result.text).toContain("Multiple OPM loaders found")
    expect(result.text).toContain("Selected group 2 of 2")
    expect(result.text).toContain("/system/opm")
    expect(result.text).toContain("Representative: /system/opm")
    expect(result.text).not.toMatch(
      /\/project\/opm|Reviewing group|Preview group|←\/→|Launch stock|Switch to OPM|Install/i,
    )
    expectResult(result, { action: "selected", groupId: "system" })
  },
)

test.skipIf(process.platform === "win32")(
  "the centered picker scrolls intact multiline rows into view and Escape closes",
  async () => {
    const shared = `/a/${"shared/".repeat(10)}`
    const first = shared + "first/opm"
    const second = shared + "second/opm"
    const extra = Array.from({ length: 9 }, (_, index) => `/extra-${index}/opm`)
    const paths = [first, second, ...extra]
    const result = await runPreview(
      {
        kind: "found",
        groups: [
          { id: first, representative: first, duplicates: [] },
          ...paths.slice(1).map((representative) => ({ id: representative, representative, duplicates: [] })),
        ],
      },
      paths.map((path, index) => [focused(path), index === paths.length - 1 ? escape : down]),
      { cols: 44, rows: 20 },
    )
    expect(result.frames[0].text.split("\n").findIndex((line) => line.includes("█▀▀█"))).toBeGreaterThan(1)
    expect(
      result.frames.every(
        (frame) =>
          frame.text.includes("↑/↓ Move") && frame.text.includes("Enter Select") && frame.text.includes("Esc Close"),
      ),
    ).toBe(true)
    expectResult(result, { action: "dismiss" })
  },
)

test.skipIf(process.platform === "win32")(
  "pages a path taller than the picker without moving the highlighted choice",
  async () => {
    const representative = `/wide/${"界".repeat(130)}/distinct-tail/opm`
    const result = await runPreview(
      { kind: "found", groups: [{ id: "wide", representative, duplicates: [] }, found.groups[1]] },
      [
        [(frame) => frame.focus.startsWith("/wide/") && frame.text.includes("PgUp/PgDn Path"), pageDown],
        [(frame) => frame.focus.endsWith("/distinct-tail/opm"), down],
        [focused("/system/opm"), escape],
      ],
      { cols: 44, rows: 14 },
    )
    expect(result.frames.find((frame) => frame.focus === "/system/opm")?.text).not.toContain("PgUp/PgDn")
    expectResult(result, { action: "dismiss" })
  },
)

test.skipIf(process.platform === "win32")("offers retry for missing loaders only when supported", async () => {
  const result = await runPreview(
    { kind: "missing", searched: ["/cfg/opm", "/project/.opencode/opm"], canRetry: true },
    [
      [focused("Close"), right],
      [focused("Retry scan"), enter],
    ],
  )
  expect(result.text).toContain("No OPM loader found")
  expect(result.text).toContain("/project/.opencode/opm")
  expect(result.text).not.toContain("Scroll")
  expect(result.frames[0].text).toContain("Enter Select")
  expectResult(result, { action: "retry" })
})

test.skipIf(process.platform === "win32")("shows incomplete scans without choosing a known loader", async () => {
  const result = await runPreview(
    {
      kind: "incomplete",
      groups: found.groups.slice(0, 1),
      problems: [{ path: "/unreadable\u001b[31m/opm", reason: "Permission denied" }],
    },
    [[focused("Close"), right + enter]],
  )
  expect(result.text).toContain("OPM loader scan incomplete")
  expect(result.text).toContain("No loader was selected.")
  expect(result.text).toContain("/unreadable\\u001b[31m/opm: Permission denied")
  expect(result.text).toContain("Known representative: /user/opm")
  expect(result.text).not.toMatch(/Selected group|Preview group|Retry scan|Scroll/)
  expect(result.frames[0].text).toContain("Enter Close")
  expectResult(result, { action: "dismiss" })
})

test.skipIf(process.platform === "win32")(
  "warns about identical copies without listing them and scrolls a long representative",
  async () => {
    const result = await runPreview(
      {
        kind: "found",
        groups: [
          {
            id: "system",
            representative: `/system/${"a".repeat(310)}/wrapped-path-tail`,
            duplicates: ["/user/opm", "/project/opm", "/leaf/opm", "/overlay/opm"],
          },
        ],
      },
      [
        [(frame) => frame.focus === "Done" && frame.text.includes("Scroll"), pageDown],
        [(frame) => frame.text.replace(/\s/g, "").includes("/wrapped-path-tail"), enter],
      ],
      { cols: 44, rows: 14 },
    )
    expect(result.text).toContain("Selected group 1 of 1")
    expect(result.text).toContain("Identical copies: 4 other locations.")
    expect(result.text).not.toMatch(/Preview group|\/overlay\/opm/)
    expect(result.frames[0].text).toContain("Enter Done")
    expectResult(result, { action: "selected", groupId: "system" })
  },
)

test.skipIf(process.platform === "win32")("small terminals only permit dismissal", async () => {
  const result = await runPreview(found, [[(frame) => frame.text.includes("Resize to 44×14"), down + enter + "q"]], {
    cols: 42,
    rows: 13,
  })
  expect(result.text).not.toContain("Multiple OPM loaders found")
  expectResult(result, { action: "dismiss" })
})

test.skipIf(process.platform === "win32")(
  "resizing out of the fallback redraws the picker before choosing",
  async () => {
    const result = await runPreview(
      found,
      [
        [(frame) => frame.text.includes("Resize to 44×14"), "resize"],
        [focused("/user/opm"), down + enter],
        [focused("/system/opm"), enter],
        [focused("Done"), enter],
      ],
      { cols: 42, rows: 13 },
    )
    expect(result.text).not.toContain("Selected group 1 of 2")
    expectResult(result, { action: "selected", groupId: "system" })
  },
)

test.skipIf(process.platform === "win32")("terminal loss rejects without returning an action", async () => {
  const result = await runPreview(found, [[focused("/user/opm"), "hangup"]])
  expect(result.code).not.toBe(0)
  expect(result.output).toContain("OPM loader preview terminal closed unexpectedly")
  expect(result.output).not.toContain("result=")
})

async function runPreview(
  data: DisplayData,
  steps: readonly (readonly [(frame: Frame) => boolean, string])[],
  size = { cols: 80, rows: 24 },
) {
  await using home = await tmpdir()
  const src = `${preview}
    import { CliRenderer, CliRenderEvents, RGBA } from "@opentui/core"
    // Native output can reach the PTY before the corresponding JavaScript frame event.
    // Capture the presented cells on that event rather than parsing differential ANSI paints.
    const highlight = RGBA.fromHex("#23344b")
    const emit = CliRenderer.prototype.emit
    CliRenderer.prototype.emit = function (event, ...args) {
      const handled = emit.call(this, event, ...args)
      if (event === CliRenderEvents.FRAME) {
        const lines = this.currentRenderBuffer.getSpanLines()
        const text = lines.map((line) => line.spans.map((span) => span.text).join("").trimEnd()).join("\\n")
        const focus = lines.map((line) => line.spans.filter((span) => span.bg.equals(highlight))
          .map((span) => span.text).join("").trim()).join("")
        process.stderr.write("\\x1b]777;opm-preview:" + Buffer.from(JSON.stringify({ text, focus })).toString("base64") + "\\x07")
      }
      return handled
    }
    const action = await show(${JSON.stringify(data)})
    console.log("result=" + JSON.stringify(action))
  `
  let output = ""
  let buffer = ""
  let step = 0
  const frames: Frame[] = []
  const child = Bun.spawn([process.execPath, "-e", src], {
    env: isolatedEnv(home.path, { TERM: "xterm-256color", COLORTERM: "truecolor", NO_COLOR: undefined }),
    terminal: {
      ...size,
      data(terminal, bytes) {
        output += bytes.toString()
        buffer += bytes.toString()
        let consumed = 0
        for (const match of buffer.matchAll(/\x1b\]777;opm-preview:([A-Za-z0-9+/=]+)\x07/g)) {
          const frame: Frame = JSON.parse(Buffer.from(match[1], "base64").toString())
          frames.push(frame)
          const next = steps[step]
          consumed = match.index + match[0].length
          if (!next || !next[0](frame)) continue
          step++
          if (next[1] === "hangup") child.kill("SIGHUP")
          else if (next[1] === "resize") terminal.resize(44, 14)
          else terminal.write(next[1])
          break
        }
        buffer = buffer.slice(consumed)
      },
    },
    timeout: 10_000,
    killSignal: "SIGKILL",
  })
  try {
    const code = await child.exited
    const text = frames.map((frame) => frame.text).join("\n")
    expect(step, `${text}\n${output.slice(-500)}`).toBe(steps.length)
    expect(output).toContain("\x1b[?1049h")
    expect(output).toContain("\x1b[48;2;8;8;8m")
    expect(output).toContain("\x1b[?1049l")
    return { code, output, text, frames }
  } finally {
    child.terminal?.close()
  }
}

function expectResult(result: Awaited<ReturnType<typeof runPreview>>, action: object) {
  expect(result.code, result.text).toBe(0)
  expect(result.output.slice(result.output.indexOf("\x1b[?1049l"))).toContain(`result=${JSON.stringify(action)}`)
}
