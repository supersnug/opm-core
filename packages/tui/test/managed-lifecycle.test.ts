import { expect, test } from "bun:test"
import path from "node:path"
import { tmpdir } from "./fixture/fixture"
import { createEventStream, createFetch, directory, json } from "./fixture/tui-client"

// A fresh renderer must really release and reacquire alternate-screen ownership. Only POSIX provides Bun.Terminal.
test.skipIf(process.platform === "win32")("managed TUI restart preserves a session draft", async () => {
  await using root = await tmpdir()
  const mutations: string[] = []
  const session = {
    id: "ses_lifecycle",
    title: "Lifecycle fixture",
    projectID: "proj_test",
    location: { directory },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, updated: 2 },
  }
  const fetch = createFetch((url, request) => {
    if (request.method === "POST" && url.pathname.startsWith("/api/session")) mutations.push(url.pathname)
    if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
    if (/^\/api\/session\/ses_lifecycle\/(message|inbox)$/.test(url.pathname)) return json({ data: [], cursor: {} })
  }, createEventStream()).fetch
  using server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => fetch(request) })
  // Interpolate the specifier so the parent's OpenTUI plugin cannot rewrite the child's import.
  const source = `
    import assert from "node:assert/strict"
    import path from "node:path"
    import { CliRenderEvents, TextareaRenderable } from ${JSON.stringify("@opentui/core")}
    import { Effect } from "effect"
    import { Global } from "@opencode/util/global"
    import { run } from "./src/app"

    const root = ${JSON.stringify(root.path)}
    const configPath = path.join(root, "cli.json")
    const endpoint = { url: ${JSON.stringify(server.url.toString())} }
    let mounts = 0, cleanups = 0, serviceRestarts = 0, serviceStops = 0
    let initialRenderer
    let rejectOwner = false
    let rejectStage = false
    let carried, armed = false, restored = 0
    await Bun.write(configPath, JSON.stringify({ animations: true }))
    const input = {
      app: { name: "test", version: "test", channel: "test" },
      server: { endpoint, service: {
        reconnect: async () => endpoint,
        restart: async () => {},
        streamOwner: async () => ({
          endpoint,
          verify: async () => { if (rejectOwner) throw new Error("Fixture owner changed") },
        }),
      } },
      args: { sessionID: "${session.id}" },
      config: { get: () => Bun.file(configPath).json(), update: async () => ({}) },
      packages: { prepare: async () => ({ directory: "" }) },
      stageTerminalRestart(state) {
        if (rejectStage) throw new Error("Fixture cannot carry draft")
        carried = state
        assert.equal(cleanups, 0)
        return () => {
          assert.equal(cleanups, 1)
          assert(initialRenderer.isDestroyed)
          armed = true
        }
      },
      managedLifecycle: {
        async restartService() { serviceRestarts++ },
        async stopService() { serviceStops++ },
      },
      contribute(host) {
        const mount = ++mounts
        const renderer = host.renderer
        assert(host.lifecycle)
        if (mount === 1) initialRenderer = renderer
        let waiting = true
        function frame() {
          const editor = renderer.currentFocusedEditor
          if (!(editor instanceof TextareaRenderable)) return
          if (waiting && mount === 1) {
            waiting = false
            process.stdout.write("LIFECYCLE READY TO TYPE")
          }
          if (!editor.plainText.includes("[Pasted ~3 lines]")) return
          renderer.off(CliRenderEvents.FRAME, frame)
          operation(editor).catch((error) => {
            process.stderr.write(error.stack + "\\n")
            process.exitCode = 1
            renderer.destroy()
          })
        }
        async function operation(editor) {
          assert.equal(host.activeSession()?.id, "${session.id}")
          assert(editor.plainText.startsWith("unsent restart draft "))
          assert(editor.extmarks.getAtOffset(24).some((mark) => mark.data?.pasted === "alpha\\nbeta\\ngamma"))
          if (mount === 1) {
            assert(host.animationsEnabled())
            editor.cursorOffset = 6
            await Bun.write(configPath, JSON.stringify({ animations: false }))
            rejectOwner = true
            await assert.rejects(host.lifecycle.restartTui(), /Fixture owner changed/)
            assert(!renderer.isDestroyed)
            assert(editor.plainText.includes("[Pasted ~3 lines]"))
            rejectOwner = false
            rejectStage = true
            await assert.rejects(host.lifecycle.restartTui(), /Fixture cannot carry draft/)
            assert(!renderer.isDestroyed)
            assert(!carried)
            assert(editor.plainText.includes("[Pasted ~3 lines]"))
            rejectStage = false
            const restart = host.lifecycle.restartTui()
            await assert.rejects(host.lifecycle.restartService(), /already running/)
            await restart
            return
          }
          assert.equal(mount, 2)
          assert.equal(cleanups, 1)
          assert.notEqual(renderer, initialRenderer)
          assert(initialRenderer.isDestroyed)
          assert.equal(host.animationsEnabled(), false)
          assert.equal(editor.cursorOffset, 6)
          await host.lifecycle.restartService()
          assert(!renderer.isDestroyed)
          await host.lifecycle.stopService()
        }
        renderer.on(CliRenderEvents.FRAME, frame)
        host.onCleanup(() => {
          renderer.off(CliRenderEvents.FRAME, frame)
          cleanups++
        })
      },
    }
    const global = Global.layerWith({
      home: root, config: root, state: path.join(root, "state"), tmp: path.join(root, "tmp"),
      data: path.join(root, "data"), cache: path.join(root, "cache"), log: path.join(root, "log"),
      bin: path.join(root, "bin"), repos: path.join(root, "repos"),
    })
    await Effect.runPromise(run(input).pipe(Effect.provide(global)))
    assert(armed && carried)
    assert.deepEqual([mounts, cleanups, serviceRestarts, serviceStops], [1, 1, 0, 0])
    await Effect.runPromise(run({
      ...input,
      args: { continue: true, prompt: "previous arguments must not be replayed" },
      restoreTerminal: { state: carried, onDraftRestored: () => restored++ },
    }).pipe(Effect.provide(global)))
    assert.deepEqual([mounts, cleanups, serviceRestarts, serviceStops], [2, 2, 1, 1])
    assert.equal(restored, 1)
  `
  let output = ""
  let sent = false
  const child = Bun.spawn([process.execPath, "-e", source], {
    cwd: path.resolve(import.meta.dir, ".."),
    env: { PATH: process.env.PATH, TERM: "xterm-256color", COLORTERM: "truecolor", HOME: root.path },
    terminal: {
      rows: 30,
      cols: 100,
      data(terminal, bytes) {
        output += bytes.toString()
        if (sent || !output.includes("LIFECYCLE READY TO TYPE")) return
        sent = true
        terminal.write("unsent restart draft \x1b[200~alpha\nbeta\ngamma\x1b[201~")
      },
    },
    timeout: 20_000,
    killSignal: "SIGKILL",
  })
  try {
    expect(await child.exited, output).toBe(0)
    expect(output.match(/\x1b\[\?1049h/g)).toHaveLength(2)
    expect(output.match(/\x1b\[\?1049l/g)).toHaveLength(2)
    expect(mutations).toEqual([])
  } finally {
    child.terminal?.close()
  }
})
