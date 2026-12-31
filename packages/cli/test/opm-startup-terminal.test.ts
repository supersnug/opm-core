import { expect, test } from "bun:test"
import { stripVTControlCharacters } from "node:util"
import { isolatedEnv } from "./fixture/environment"
import { tmpdir } from "./fixture/tmpdir"

const startup = `import { open } from "./src/services/opm-startup"`
const enter = "\r"
const right = "\x1b[C"
const left = "\x1b[D"
const escape = "\x1b"
const repeatEnter = "\x1b[13;1:2u"
const repeatRight = "\x1b[1;1:2C"
const focused = (label: string) => `\x1b[48;2;35;52;75m ${label} `
const frameDone = "\x1b]777;opm-test-frame-done\x07"

test("piped input cannot choose a service, even with confirmation keys", async () => {
  await using home = await tmpdir()
  const child = Bun.spawn([process.execPath, "-e", `${startup}; await open()`], {
    env: isolatedEnv(home.path),
    stdin: new Blob([right + right + enter + right + enter]),
    stdout: "pipe",
    stderr: "pipe",
  })
  expect(await new Response(child.stderr).text()).toContain("requires an interactive terminal")
  expect(await child.exited).not.toBe(0)
  expect(await new Response(child.stdout).text()).toBe("")
})

// Bun.Terminal provides a real PTY on Unix. Only run the startup UI in the child;
// none of the terminal choices below can reach the service launcher.
test.skipIf(process.platform === "win32").each([
  {
    name: "shows recruitment and handoff copy, then defaults to Quit at minimum size",
    choice: "quit",
    cols: 44,
    rows: 14,
    progress: true,
    steps: [["Quit", enter]],
  },
  {
    name: "moves both directions and launches stock",
    choice: "stock",
    steps: [
      ["Quit", right],
      ["Launch stock", left],
      ["Quit", right],
      ["Launch stock", enter],
    ],
    work: true,
  },
  {
    name: "defaults to Go back on confirmation",
    choice: "quit",
    cols: 44,
    rows: 14,
    work: true,
    layout: true,
    steps: [
      ["Quit", right],
      ["Launch stock", right],
      ["Switch to OPM", enter],
      ["Go back", enter],
      ["Quit", escape],
    ],
  },
  {
    name: "Escape from confirmation returns to Quit",
    choice: "quit",
    steps: [
      ["Quit", right],
      ["Launch stock", right],
      ["Switch to OPM", enter],
      ["Go back", escape],
      ["Quit", enter],
    ],
  },
  {
    name: "requires a fresh Enter on a painted destructive choice",
    choice: "switch",
    steps: [
      ["Quit", right],
      ["Launch stock", right],
      ["Switch to OPM", enter + right + enter],
      ["Go back", repeatRight + right + enter],
      ["Confirm switch", repeatEnter + left],
      ["Go back", right],
      ["Confirm switch", enter],
    ],
  },
  { name: "terminal loss rejects the choice", choice: "terminal loss", steps: [["Quit", "hangup"]] },
  { name: "small terminal only permits quitting", choice: "quit", cols: 42, rows: 13, small: true, steps: [] },
])("$name and restores the terminal", async (scenario) => {
  await using home = await tmpdir()
  const src = `${startup}
    import { CliRenderer, CliRenderEvents } from "@opentui/core"
    // The PTY can receive the frame bytes before OpenTUI notifies its listeners.
    // Mark the actual completion event in this isolated child before injecting a key.
    let renderer
    const emit = CliRenderer.prototype.emit
    CliRenderer.prototype.emit = function (event, ...args) {
      const handled = emit.call(this, event, ...args)
      if (event === CliRenderEvents.FRAME) {
        renderer = this
        const lines = this.currentRenderBuffer.getSpanLines().map(({ spans }) =>
          spans.map(({text}) => text).join("").trimEnd()
        )
        process.stderr.write("\\x1b]777;opm-stock-layout:" + Buffer.from(JSON.stringify(lines)).toString("base64") + "\\x07")
        process.stderr.write(${JSON.stringify(frameDone)})
      }
      return handled
    }
    const ui = await open()
    if (${scenario.progress === true}) {
      for (const stage of ["launching", "loading"]) {
        const painted = new Promise((resolve) => renderer.once(CliRenderEvents.FRAME, () => {
          const lines = renderer.currentRenderBuffer.getSpanLines()
          const line = lines.map(({ spans }) => spans.map(({ text }) => text).join("").trim())
            .find((text) => text.endsWith("…"))
          process.stderr.write("\\x1b]777;opm-test-progress:" + (line ?? "") + "\\x07")
          resolve()
        }))
        ui.progress(stage)
        await painted
      }
    }
    const choice = await ui.choose({
      pid: 123, version: "2.4.1",
      activeSessions: ${scenario.work ? 0 : "undefined"}
    })
    await ui.close()
    console.log("choice=" + choice)
  `
  let output = ""
  let last = ""
  let step = 0
  const child = Bun.spawn([process.execPath, "-e", src], {
    env: isolatedEnv(home.path, { TERM: "xterm-256color", COLORTERM: "truecolor", NO_COLOR: undefined }),
    terminal: {
      cols: scenario.cols ?? 80,
      rows: scenario.rows ?? 24,
      data(terminal, bytes) {
        output += bytes.toString()
        last += bytes.toString()
        const completed = last.lastIndexOf(frameDone)
        if (completed === -1) return
        const drawn = last.slice(0, completed)
        const text = stripVTControlCharacters(drawn).replace(/\s/g, "")
        if (scenario.small && step === 0 && text.includes("Resizeto44×14")) {
          step++
          terminal.write(right + right + enter + "q")
        }
        const next = scenario.steps[step]
        if (!next || !drawn.includes(focused(next[0]))) return
        step++
        last = ""
        if (next[1] === "hangup") child.kill("SIGHUP")
        else terminal.write(next[1])
      },
    },
    timeout: 10_000,
    killSignal: "SIGKILL",
  })
  try {
    const code = await child.exited
    const text = stripVTControlCharacters(output).replace(/\s/g, "")
    expect(text).toContain("Checkingthelocalservice")
    if (scenario.progress) {
      const progress = Array.from(output.matchAll(/\x1b\]777;opm-test-progress:([^\x07]*)\x07/g), ([, line]) => line)
      expect(progress).toEqual(["Launching OPM…", "Opening the terminal interface…"])
    }
    const layouts = Array.from(output.matchAll(/\x1b\]777;opm-stock-layout:([A-Za-z0-9+/=]+)\x07/g), ([, encoded]) => {
      const rows: string[] = JSON.parse(Buffer.from(encoded, "base64").toString())
      return rows
    })
    const interactive = layouts.filter((rows) =>
      rows.some((line) => /Stock OpenCode is running|Stop this stock service|Resize to 44×14/.test(line)),
    )
    expect(interactive.length).toBeGreaterThan(0)
    for (const rows of interactive) {
      const last = rows.at(-1) ?? ""
      const legend = rows.some((line) => line.includes("Resize to"))
        ? "q Quit"
        : rows.some((line) => line.includes("Stop this stock service"))
          ? "←/→ Move   Enter Select   Esc Back"
          : "←/→ Move   Enter Select   Esc Quit"
      expect(rows).toHaveLength(scenario.rows ?? 24)
      expect(last.trim()).toBe(legend)
      expect(Math.abs(last.length - legend.length - ((scenario.cols ?? 80) - last.length))).toBeLessThanOrEqual(1)
      expect(rows.slice(0, -1).some((line) => line.trim() === legend)).toBe(false)
    }
    for (const rows of layouts.filter((rows) =>
      rows.some((line) => /Checking the local service|Launching OPM|Opening the terminal interface/.test(line)),
    ))
      expect(rows.at(-1)).toBe("")
    if (scenario.layout) {
      for (const [title, action] of [
        ["Stock OpenCode is running", "Quit"],
        ["Stop this stock service and switch to OPM?", "Go back"],
      ]) {
        const frame = layouts
          .map((rows) => rows.map((line) => line.trim()))
          .find((rows) => rows.includes(title) && rows.some((line) => line.startsWith(action)))
        expect(frame).toBeDefined()
        const start = frame!.indexOf(title)
        expect(frame!.slice(start + 1, start + 4)).toEqual([
          "PID 123 · version 2.4.1",
          "Active foreground sessions observed: 0",
          "",
        ])
        expect(frame!.slice(start + 4, start + 6).join(" ")).toBe(
          "Switching can interrupt active work and disconnect clients.",
        )
        expect(frame![start + 6]).toStartWith(action)
      }
    }
    expect(output).toContain("\x1b[48;2;8;8;8m")
    if (scenario.small) {
      expect(text).toContain("Resizeto44×14")
      expect(text).not.toContain("SwitchtoOPM")
    } else {
      expect(text).toContain("█▀▀█")
      expect(text).toContain("PID123·version2.4.1")
      expect(text).toContain("Switchingcaninterruptactiveworkanddisconnectclients.")
      expect(text).not.toContain("cannotbefullyenumerated")
      expect(text.includes("Activeforegroundsessionsobserved:0")).toBe(scenario.work ?? false)
      expect(step, text).toBe(scenario.steps.length)
    }
    expect(output).not.toMatch(/upgrad|updat/i)
    expect(output).toContain("\x1b[?1049h")
    expect(output).toContain("\x1b[?1049l")
    if (scenario.choice === "terminal loss") {
      expect(code).not.toBe(0)
      expect(output).toContain("OPM startup terminal closed unexpectedly")
      expect(output).not.toContain("choice=switch")
      return
    }
    expect(code, text).toBe(0)
    expect(output.slice(output.indexOf("\x1b[?1049l"))).toContain(`choice=${scenario.choice}`)
  } finally {
    child.terminal?.close()
  }
})

// Bun.Terminal supplies an actual Unix PTY; no service or loader process is launched.
test.skipIf(process.platform === "win32").each([false, true])(
  "blank startup and loader renderer lifetime (mount failure=%s)",
  async (broken) => {
    await using home = await tmpdir()
    const src = `${startup}
      import assert from "node:assert/strict"
      import { CliRenderEvents } from "@opentui/core"
      import { createElement, setProp, useKeyboard, useRenderer } from "@opentui/solid"
      const ui = await open({ intro: false })
      let renderer, host, cleaned = 0, received = 0
      const input = Promise.withResolvers()
      const mounted = await ui.takeover((view) => {
        host = view
        renderer = view.renderer
        assert.deepEqual(view.renderer.root.getChildren(), [view.root])
        const text = view.text({ content: "LLLLLL" })
        view.onCleanup(() => cleaned++)
        view.onKey((key) => {
          if (key.eventType !== "press" || key.name !== "x") return
          received++
          input.resolve()
        })
        view.onProgress((event) => {
          assert.equal(event.type, "service")
          text.content = event.message
        })
        if (${broken}) throw new Error("fixture mount failed")
      }).catch((error) => {
        assert.equal(error.message, "fixture mount failed")
        assert.equal(cleaned, 1)
        assert(host.root.isDestroyed)
        assert(renderer.isDestroyed)
        return null
      })
      if (!mounted) {
        assert(${broken})
        console.log("completed failed mount")
      } else {
        const statusPainted = new Promise((resolve) => renderer.once(CliRenderEvents.FRAME, resolve))
        mounted.progress({ type: "service", message: "SSSSSS" })
        await statusPainted
        await input.promise
        const handoff = ui.handoff()
        assert.equal(handoff.renderer, renderer)
        const appInput = Promise.withResolvers()
        handoff.mount(() => {
          assert.equal(cleaned, 1)
          assert(host.root.isDestroyed)
          assert(host.signal.aborted)
          assert.equal(useRenderer(), renderer)
          useKeyboard((key) => {
            if (key.name === "y") appInput.resolve()
          })
          const label = createElement("text")
          setProp(label, "content", "AAAAAA")
          return label
        })
        await ui.close()
        assert(!renderer.isDestroyed)
        await appInput.promise
        assert.equal(received, 1)
        renderer.destroy()
        await renderer.closed
        console.log("completed successful handoff")
      }
    `
    let output = ""
    let sent = 0
    const child = Bun.spawn([process.execPath, "-e", src], {
      env: isolatedEnv(home.path, { TERM: "xterm-256color", COLORTERM: "truecolor", NO_COLOR: undefined }),
      terminal: {
        cols: 80,
        rows: 24,
        data(terminal, bytes) {
          output += bytes.toString()
          const view = stripVTControlCharacters(output)
          if (sent === 0 && view.includes("SSSSSS")) {
            sent++
            terminal.write("x")
          }
          if (sent === 1 && view.includes("AAAAAA")) {
            sent++
            terminal.write("y")
          }
        },
      },
      timeout: 10_000,
      killSignal: "SIGKILL",
    })
    try {
      expect(await child.exited, output).toBe(0)
      expect(output.match(/\x1b\[\?1049h/g)).toHaveLength(1)
      expect(output.match(/\x1b\[\?1049l/g)).toHaveLength(1)
      expect(output).toContain("\x1b[48;2;8;8;8m")
      expect(stripVTControlCharacters(output).replace(/\s+/g, "")).not.toContain("Checkingthelocalservice")
      if (broken) expect(output).toContain("completed failed mount")
      else {
        expect(output).toContain("LLLLLL")
        expect(sent).toBe(2)
        expect(output).toContain("completed successful handoff")
      }
    } finally {
      child.terminal?.close()
    }
  },
)
