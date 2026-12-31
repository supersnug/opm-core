import { expect, test } from "bun:test"
import { isolatedEnv } from "./fixture/environment"
import { tmpdir } from "./fixture/tmpdir"

const setup = `
  import { OpmLoaderRecovery as recovery } from "./src/services/opm-loader-recovery"
  const owner = { pid: 123, version: "2.4.1", activeSessions: 0 }
  const candidate = { directory: "/project/.opencode/opm", fingerprint: "test", source: "project" }
  const user = { directory: "/user/opm", fingerprint: "other", source: "user" }
  const group = (copy) => ({ fingerprint: copy.fingerprint, representative: copy, copies: [copy] })
  const missing = { kind: "missing", searched: ["/user/opm", candidate.directory] }
  const incomplete = {
    kind: "incomplete", groups: [], problems: [{ path: candidate.directory, reason: "loader.ts is unusable" }]
  }
  const found = { kind: "found", groups: [group(user), group(candidate)] }
  const duplicates = { kind: "found", groups: [{ ...group(user), copies: [user, candidate] }] }
  const recover = (scan, preflight = async () => undefined, backup = async () => "acknowledged-not-saved") =>
    recovery.mismatch({
      owner, scan, preflight, backup: () => {
        process.stderr.write("fixture: backup request started\\n")
        return backup()
      },
    })
  let checks = 0
  const check = async () => { checks++ }
`
const enter = "\r"
const down = "\x1b[B"
const left = "\x1b[D"
const right = "\x1b[C"
const escape = "\x1b"
const pageDown = "\x1b[6~"
const repeatEnter = "\x1b[13;1:2u"

type Step = {
  readonly title: string
  readonly focus: string
  readonly key: string
  readonly contains?: string
  readonly resize?: readonly [number, number]
}
const step = (title: string, focus: string, key: string, contains?: string): Step => ({ title, focus, key, contains })
const resize = (title: string, focus: string, width: number, height: number): Step => ({
  ...step(title, focus, ""),
  resize: [width, height],
})
const mismatch = "OPM loader mismatch"
const consent = "Run this project OPM loader?"
const stop = "Confirm stopping the service"
const restart = "Confirm restarting the service"
const quit = "Quit this TUI"
const stopAction = "Stop background service"
const restartAction = "Restart with a found loader"
const compact = (text: string) => text.replace(/\s/g, "")
type Style = "heading" | "detail" | "warning"
const styled = (style: Style, text: string) => ({ style, text })
const row = (text: string) => ({ text })
const blank = row("")
const risk = styled("warning", "Stopping can interrupt active work")
const restartPicker = [
  step(mismatch, quit, right),
  step(mismatch, stopAction, right),
  step(mismatch, restartAction, enter),
  step("Multiple OPM loaders found", "/user/opm", down),
  step("Multiple OPM loaders found", "/project/.opencode/opm", enter),
  step(consent, "Do not run", right),
  step(consent, "Run this loader", enter),
]

// Bun.Terminal provides a native Unix PTY. The fixture renders decisions but never calls a service.
test.skipIf(process.platform === "win32").each([
  {
    name: "missing loader closes without displaying any search paths",
    code: "recovery.choose(missing)",
    steps: [step("No OPM loader found", "Close", enter)],
    layout: [
      styled("heading", "No OPM loader found"),
      blank,
      styled("detail", "No loader was found in the configured locations."),
      blank,
      row("Close"),
    ],
    absent: ["/user/opm", "/project/.opencode/opm"],
    result: "undefined",
  },
  {
    name: "incomplete or unusable loader cannot be selected",
    code: "recovery.choose(incomplete)",
    steps: [step("OPM loader scan incomplete", "Close", enter)],
    text: ["loader.ts is unusable"],
    layout: [
      styled("heading", "OPM loader scan incomplete"),
      blank,
      styled("detail", "Some locations could not be checked. No loader was selected."),
      styled("detail", "loader.ts is unusable"),
      blank,
      row("Close"),
    ],
    result: "undefined",
  },
  {
    name: "distinct loaders use the existing list but do not show a selected-group step",
    code: "(await recovery.choose(found))?.directory",
    steps: [
      step("Multiple OPM loaders found", "/user/opm", down),
      step("Multiple OPM loaders found", "/project/.opencode/opm", enter),
    ],
    absent: ["Selected group", "Representative:", "Done"],
    result: '"/project/.opencode/opm"',
  },
  {
    name: "live picker reserves its bottom row with long paths and repaints after resize",
    code: ` (await recovery.choose({
      kind: "found", groups: [group(user), group({...candidate, directory: "/" + "x".repeat(700)})],
    }))?.directory`,
    steps: [
      resize("Multiple OPM loaders found", "/user/opm", 40, 12),
      resize("Resize to 44×14", "", 44, 14),
      step("Multiple OPM loaders found", "/user/opm", enter),
    ],
    result: '"/user/opm"',
  },
  {
    name: "compact incomplete scan scrolls long diagnostics without losing Close",
    code: `recovery.choose({
      ...incomplete,
      problems: Array.from({length: 12}, (_, i) => ({ path: "/diagnostic/" + i, reason: "Unusable loader." })),
    })`,
    cols: 44,
    rows: 14,
    steps: [
      step("OPM loader scan incomplete", "Close", pageDown, "PgUp/PgDn"),
      step("OPM loader scan incomplete", "Close", enter, "/diagnostic/11"),
    ],
    result: "undefined",
  },
  {
    name: "bootstrap failure shows phase and a safe diagnostic",
    code: 'recovery.bootstrapFailure({ target: "service", directory: candidate.directory, detail: "Safe detail." })',
    steps: [step("OPM loader bootstrap failed", "Close", escape)],
    text: ["did not complete service bootstrap", "Safe detail."],
    layout: [
      styled("heading", "OPM loader bootstrap failed"),
      blank,
      styled("detail", "did not complete service bootstrap"),
      styled("detail", "loader.ts"),
      styled("detail", "Safe detail."),
      blank,
      row("Close"),
    ],
    result: "undefined",
  },
  {
    name: "project loader consent displays the exact entrypoint but defaults to denial",
    code: "recovery.consent(candidate)",
    steps: [step(consent, "Do not run", enter)],
    text: ["/project/.opencode/opm/loader.ts", "can run code with your user permissions"],
    layout: [
      styled("heading", consent),
      styled("detail", "/project/.opencode/opm/loader.ts"),
      styled("detail", "Continue only if you trust"),
      blank,
      styled("warning", "can run code with your user permissions"),
      row("Do not run"),
    ],
    result: "false",
  },
  {
    name: "project loader consent requires a newly painted choice",
    code: "recovery.consent(candidate)",
    steps: [step(consent, "Do not run", right + enter), step(consent, "Run this loader", repeatEnter + enter)],
    result: "true",
  },
  {
    name: "an undersized terminal cannot authorize a project loader",
    code: "recovery.consent(candidate)",
    cols: 40,
    rows: 12,
    steps: [step("Resize to 44×14", "", right + enter + "q")],
    absent: ["Run this loader"],
    result: "false",
  },
  {
    name: "warm mismatch shows verified activity and hides restart without an eligible loader",
    code: "(await recover(missing)).action",
    cols: 44,
    rows: 14,
    steps: [step(mismatch, quit, enter)],
    backupWait: true,
    centered: ["OPM loader mismatch", "Active foreground sessions observed: 0"],
    layout: [
      styled("heading", mismatch),
      styled("detail", "Verified service: PID 123"),
      styled("detail", "Active foreground sessions observed: 0"),
      styled("detail", "No local OPM loader was found."),
      blank,
      risk,
      styled("warning", "disconnect clients."),
      row(quit),
    ],
    text: [
      "PID 123 · version 2.4.1",
      "Active foreground sessions observed: 0",
      "Stopping can interrupt active work and disconnect clients.",
    ],
    absent: [restartAction, "The service acknowledged the backup request.", "No backup was saved."],
    result: '"quit"',
  },
  {
    name: "warm mismatch failure retains the reason and only offers Quit",
    code: '[(await recover(found, check, async () => { checks++; return "refused" })).action, checks]',
    steps: [step(mismatch, quit, right + enter)],
    cols: 44,
    rows: 14,
    backupWait: true,
    text: [
      "Stop and restart are unavailable.",
      "The backup request was not acknowledged: the service refused it or could not be reached.",
    ],
    layout: [
      styled("warning", "Stop and restart are unavailable."),
      styled("warning", "The backup request was not acknowledged:"),
      styled("warning", "the service refused it or could not be"),
      styled("warning", "reached."),
      row(quit),
    ],
    absent: [stopAction, restartAction, "No backup was saved."],
    result: '["quit",1]',
  },
  {
    name: "warm stop confirmation defaults to Go back, then Quit",
    code: "(await recover(incomplete)).action",
    steps: [
      step(mismatch, quit, right),
      step(mismatch, stopAction, enter + enter),
      step(stop, "Go back", enter),
      step(mismatch, quit, enter),
    ],
    layoutStep: 2,
    layout: [
      styled("heading", stop),
      styled("detail", "Verified service: PID 123"),
      styled("detail", "Active foreground sessions observed: 0"),
      blank,
      risk,
      row("Go back"),
    ],
    absent: [restartAction],
    result: '"quit"',
  },
  {
    name: "warm stop requires a new Enter on Confirm stop",
    code: "(await recover(found)).action",
    horizontal: true,
    steps: [
      step(mismatch, quit, down + right),
      step(mismatch, stopAction, enter),
      step(stop, "Go back", right + enter),
      step(stop, "Confirm stop", enter),
    ],
    text: [restartAction],
    result: '"stop"',
  },
  {
    name: "restart actions remain navigable on a narrow terminal without accepting vertical keys",
    code: "(await recover(found)).action",
    cols: 44,
    rows: 14,
    steps: [
      step(mismatch, quit, down + right),
      step(mismatch, stopAction, right),
      step(mismatch, restartAction, escape),
    ],
    result: '"quit"',
  },
  {
    name: "declining project consent cancels restart before preflight",
    code: "[(await recover(found, check)).action, checks]",
    steps: [...restartPicker.slice(0, 5), step(consent, "Do not run", enter)],
    absent: [restart],
    result: '["quit",0]',
  },
  {
    name: "warm restart choice, consent and default-cancel confirmation share one renderer",
    code: "[(await recover(found, check)).action, checks]",
    steps: [...restartPicker, step(restart, "Cancel restart", enter)],
    layoutStep: restartPicker.length,
    layout: [
      styled("heading", restart),
      styled("detail", "Verified service: PID 123"),
      styled("detail", "Active foreground sessions observed: 0"),
      styled("detail", "New loader: /project/.opencode/opm"),
      blank,
      risk,
      row("Cancel restart"),
    ],
    text: ["no recorded loader fingerprint", "New loader: /project/.opencode/opm"],
    result: '["quit",1]',
  },
  {
    name: "warm restart returns the precise candidate only after separate confirmation and recheck",
    code: "[(await recover(found, check)), checks]",
    steps: [
      ...restartPicker,
      step(restart, "Cancel restart", right),
      step(restart, "Confirm restart", left),
      step(restart, "Cancel restart", right),
      step(restart, "Confirm restart", enter),
    ],
    result:
      '[{"action":"restart","loader":{"directory":"/project/.opencode/opm","fingerprint":"test","source":"project"}},2]',
  },
  {
    name: "a failed final preflight shows the exact problem in place and never returns restart",
    code: '[(await recover(found, async () => ++checks === 2 ? "Loader changed." : undefined)).action, checks]',
    steps: [
      ...restartPicker,
      step(restart, "Cancel restart", right),
      step(restart, "Confirm restart", enter),
      step("OPM loader scan incomplete", "Close", enter),
    ],
    text: ["/project/.opencode/opm: Loader changed."],
    result: '["quit",2]',
  },
  {
    name: "restart without a picker or project consent can still cancel pending validation",
    code: "[(await recover(duplicates, async () => { checks++; return new Promise(() => {}) })).action, checks]",
    steps: [
      step(mismatch, quit, right),
      step(mismatch, stopAction, right),
      step(mismatch, restartAction, enter),
      step("Checking loader…", restartAction, escape),
    ],
    absent: [restart, "Multiple OPM loaders found", consent],
    result: '["quit",1]',
  },
])("$name", async (scenario) => {
  await using home = await tmpdir()
  const frames: { text: string; focus: string; styled: Record<Style, string>[] }[] = []
  const painted: string[] = []
  let output = ""
  let buffer = ""
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      "--preload",
      "./test/fixture/opm-loader-picker-frames.ts",
      "-e",
      `${setup}\nconsole.log("choice=" + JSON.stringify(await (${scenario.code})))`,
    ],
    {
      env: isolatedEnv(home.path, { TERM: "xterm-256color", COLORTERM: "truecolor", NO_COLOR: undefined }),
      terminal: {
        cols: scenario.cols ?? 80,
        rows: scenario.rows ?? 24,
        data(terminal, bytes) {
          output += bytes.toString()
          buffer += bytes.toString()
          let consumed = 0
          for (const match of buffer.matchAll(/\x1b\]777;opm-picker-frame:([A-Za-z0-9+/=]+)\x07/g)) {
            consumed = match.index + match[0].length
            const expected = scenario.steps[frames.length]
            const frame = JSON.parse(Buffer.from(match[1], "base64").toString())
            painted.push(frame.text)
            if (!expected) continue
            if (compact(frame.focus) !== compact(expected.focus)) continue
            if (!frame.text.includes(expected.title)) continue
            if (expected.contains && !frame.text.includes(expected.contains)) continue
            frames.push(frame)
            if (expected.resize) terminal.resize(...expected.resize)
            else terminal.write(expected.key)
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
      frames.map((frame) => compact(frame.focus)),
      frames.map((frame) => frame.text).join("\n\n") || output.slice(-3000),
    ).toEqual(scenario.steps.map((expected) => compact(expected.focus)))
    expect(code, output.slice(-1500)).toBe(0)
    let width = scenario.cols ?? 80
    let height = scenario.rows ?? 24
    for (const [index, frame] of frames.entries()) {
      const rows = frame.text.split("\n")
      const footer = rows.at(-1) ?? ""
      const legend = footer.trim()
      const expected = scenario.steps[index]
      expect(rows).toHaveLength(height)
      expect(frame.styled.at(-1)?.detail).toBe(legend)
      expect(Math.abs(footer.length - legend.length - (width - footer.length))).toBeLessThanOrEqual(1)
      expect(rows.slice(0, -1).some((line) => line.trim() === legend)).toBe(false)
      if (expected.title === "Checking loader…") expect(legend).toBe("Checking loader…   Esc Cancel")
      else if (expected.title.startsWith("Resize")) expect(legend).toBe("q Close")
      else if (expected.focus === "Close") expect(legend).toContain("Enter Close")
      else if (scenario.name.includes("only offers Quit")) expect(legend).toBe("Enter Quit   Esc Close")
      else expect(legend).toContain("Enter Select")
      expect(legend).not.toMatch(/\bEnter(?:\s{2,}|$)/)
      if (expected.resize) [width, height] = expected.resize
    }
    const text = frames.map((frame) => frame.text.trim().replace(/\s+/g, " ")).join("\n")
    for (const expected of scenario.text ?? []) expect(text).toContain(expected)
    if (scenario.layout) {
      const frame = frames[scenario.layoutStep ?? 0]
      const rows = frame.text.split("\n")
      const first = rows.findIndex((line) => line.includes(scenario.layout[0].text))
      expect(first).toBeGreaterThanOrEqual(0)
      for (const [index, item] of scenario.layout.entries()) {
        const line = first + index
        if (!item.text) expect(rows[line].trim()).toBe("")
        else if ("style" in item) expect(frame.styled[line][item.style], frame.text).toContain(item.text)
        else expect(rows[line], frame.text).toContain(item.text)
      }
    }
    for (const absent of scenario.absent ?? []) expect(painted.join("\n")).not.toContain(absent)
    if (scenario.backupWait) {
      const first = painted.findIndex((frame) => frame.includes("Backing up OPM data…"))
      const settled = painted.findIndex((frame) => frame.includes(mismatch))
      expect(first).toBeGreaterThanOrEqual(0)
      expect(settled).toBeGreaterThan(first)
      expect(painted[first]).not.toContain(quit)
      expect(painted[first].split("\n").at(-1)).toBe("")
      const message = output.indexOf("Backing up OPM data…")
      const request = output.indexOf("fixture: backup request started")
      expect(message).toBeGreaterThanOrEqual(0)
      expect(request).toBeGreaterThan(message)
    }
    for (const centered of scenario.centered ?? []) {
      const line = frames[0].text.split("\n").find((text) => text.includes(centered))
      expect(line).toBeDefined()
      if (line) {
        const left = line.length - line.trimStart().length
        const right = (scenario.cols ?? 80) - line.length
        expect(Math.abs(left - right)).toBeLessThanOrEqual(1)
      }
    }
    if (scenario.horizontal)
      expect(
        frames[0].text
          .split("\n")
          .some((line) => line.includes(quit) && line.includes(stopAction) && line.includes(restartAction)),
      ).toBe(true)
    expect(output.match(/\x1b\[\?1049h/g)).toHaveLength(1)
    expect(output.match(/\x1b\[\?1049l/g)).toHaveLength(1)
    expect(output.slice(output.lastIndexOf("\x1b[?1049l"))).toContain(`choice=${scenario.result}`)
  } finally {
    child.terminal?.close()
  }
})

test("recovery rejects piped consent input", async () => {
  await using home = await tmpdir()
  const child = Bun.spawn([process.execPath, "-e", `${setup}\nawait recovery.consent(candidate)`], {
    env: isolatedEnv(home.path),
    stdin: new Blob([right + enter]),
    stdout: "pipe",
    stderr: "pipe",
  })
  expect(await new Response(child.stderr).text()).toContain("requires an interactive terminal")
  expect(await child.exited).not.toBe(0)
})

test("one eligible group returns its representative silently even if it has duplicate locations", async () => {
  await using home = await tmpdir()
  const child = Bun.spawn(
    [process.execPath, "-e", `${setup}\nconsole.log((await recovery.choose(duplicates)).directory)`],
    { env: isolatedEnv(home.path), stdin: "ignore", stdout: "pipe", stderr: "pipe" },
  )
  expect(await new Response(child.stdout).text()).toBe("/user/opm\n")
  expect(await new Response(child.stderr).text()).toBe("")
  expect(await child.exited).toBe(0)
})
