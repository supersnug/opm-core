import assert from "node:assert/strict"
import fs from "node:fs/promises"
import { createConnection, createServer, type Socket } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { stripVTControlCharacters } from "node:util"
import { visualInput } from "./opm-smoke-visual-input"

export const relayMount = "/kitty-relay"
const socketName = "pty"
const failureName = "launch-error"
const title = "OPM Messaging Demo — Peer"
const maxInput = 4096
const maxQueue = 1024 * 1024

export async function prepareKittyRelay() {
  const kitty = Bun.which("kitty")
  assert.ok(kitty, "--two-terminals requires Kitty (kitty on PATH)")
  assert.ok(
    process.env.DISPLAY || process.env.WAYLAND_DISPLAY,
    "--two-terminals requires a graphical session (DISPLAY or WAYLAND_DISPLAY)",
  )
  const directory = await fs.mkdtemp(path.join(tmpdir(), "opm-kitty-"))
  return { kitty, directory }
}

export async function launchKittyRelay(relay: Awaited<ReturnType<typeof prepareKittyRelay>>, sandbox: Promise<number>) {
  let done = false
  void sandbox.then(() => (done = true))
  let kitty: Bun.Subprocess | undefined
  let diagnostics: Promise<void> | undefined
  try {
    const socket = path.join(relay.directory, socketName)
    // The sandbox creates this only after Enter. Don't start a GUI at the launch prompt.
    while (!done && !(await fs.stat(socket).catch(() => undefined))?.isSocket()) await Bun.sleep(30)
    if (done) return
    const child = Bun.spawn(
      [
        relay.kitty,
        "--config",
        "NONE",
        "--override",
        "allow_remote_control=no",
        "--override",
        "shell_integration=disabled",
        "--override",
        "confirm_os_window_close=0",
        "--title",
        title,
        process.execPath,
        "--no-env-file",
        import.meta.path,
        socket,
      ],
      {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "pipe",
        env: { ...process.env, XDG_CACHE_HOME: relay.directory },
      },
    )
    kitty = child
    let tail = ""
    diagnostics = (async () => {
      const decoder = new TextDecoder()
      // Kitty logs terminal protocol warnings to stderr; never paint them over the primary TUI.
      for await (const bytes of child.stderr) tail = (tail + decoder.decode(bytes, { stream: true })).slice(-2000)
    })()
    const code = await Promise.race([sandbox.then(() => undefined), kitty.exited])
    if (code !== undefined && code !== 0) {
      await diagnostics
      const detail = stripVTControlCharacters(tail).trim().replace(/\s+/g, " ")
      throw new Error(`Kitty exited with status ${code}${detail ? `: ${detail}` : ""}`)
    }
  } catch (error) {
    const message = `Could not open the Kitty peer window: ${String(error)}. Check the graphical session.`
    const failure = path.join(relay.directory, failureName)
    await fs.writeFile(`${failure}.tmp`, message, { mode: 0o600 })
    await fs.rename(`${failure}.tmp`, failure)
    if (done) throw new Error(message)
  } finally {
    if (kitty) {
      // Closing the sandbox's socket causes the relay and its Kitty window to exit.
      // Escalate only on this invocation's Kitty process if it doesn't close on EOF.
      await Promise.race([kitty.exited, Bun.sleep(500)])
      if (kitty.exitCode === null && kitty.signalCode === null) kitty.kill("SIGKILL")
      await kitty.exited
      await diagnostics
    }
  }
}

export async function serveKittyPeer(options: {
  bin: string
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  registered: (pid: number) => Promise<boolean>
  signal: AbortSignal
  abort: () => void
}) {
  const { signal } = options
  let failure: Error | undefined
  let connection: Socket | undefined
  let peer: Bun.Subprocess | undefined
  const launchError = path.join(relayMount, failureName)
  const server = createServer((socket) => {
    if (connection || signal.aborted) {
      socket.destroy()
      return
    }
    connection = socket
    server.close()
    let pending: Buffer = Buffer.alloc(0)
    let submittedInput = 0
    const input = visualInput((bytes) => {
      // Bun accepts and buffers writes; it does not expose the current PTY input queue size.
      submittedInput += bytes.length
      assert.ok(submittedInput <= maxQueue, "Kitty peer stopped accepting PTY input")
      peer?.terminal?.write(bytes)
    }, options.abort)
    socket.on("error", (error: NodeJS.ErrnoException) => {
      // Closing the Kitty window can cut a write short; the close handler retires its PTY.
      if (error.code !== "ECONNRESET" && error.code !== "EPIPE") failure ??= error
    })
    socket.on("close", () => {
      if (peer?.exitCode === null && peer.signalCode === null) peer.kill("SIGKILL")
    })
    socket.on("data", (chunk: Buffer) => {
      try {
        pending = pending.length ? Buffer.concat([pending, chunk]) : chunk
        while (pending.length >= 3) {
          const kind = pending[0]
          const length = pending.readUInt16BE(1)
          assert.ok(
            (kind === 0 && length > 0 && length <= maxInput) || (kind === 1 && length === 4),
            "Invalid PTY frame",
          )
          if (pending.length < 3 + length) return
          const bytes = pending.subarray(3, 3 + length)
          pending = pending.subarray(3 + length)
          if (kind === 0) {
            assert.ok(peer, "PTY input arrived before the initial size")
            input(bytes)
            continue
          }
          const cols = bytes.readUInt16BE(0)
          const rows = bytes.readUInt16BE(2)
          assert.ok(cols >= 1 && rows >= 1 && cols <= 1000 && rows <= 1000, "Invalid PTY size")
          if (peer) {
            peer.terminal?.resize(cols, rows)
            continue
          }
          peer = Bun.spawn([options.bin, ...options.args], {
            cwd: options.cwd,
            env: options.env,
            terminal: {
              cols,
              rows,
              drain() {
                submittedInput = 0
              },
              data(_terminal, output) {
                if (socket.destroyed) return
                if (socket.writableLength + output.length > maxQueue) {
                  failure ??= new Error("Kitty peer stopped reading PTY output")
                  socket.destroy()
                  return
                }
                socket.write(output)
              },
            },
          })
          void peer.exited.then((code) => {
            if (code !== 0 && !signal.aborted && !socket.destroyed)
              failure ??= new Error(`Kitty peer TUI exited: ${code}`)
            socket.end()
          })
        }
      } catch (error) {
        failure ??= new Error(`Kitty peer relay failed: ${String(error)}`)
        socket.destroy()
      }
    })
  })
  server.on("error", (error) => (failure ??= error))
  server.listen(path.join(relayMount, socketName))
  const deadline = Date.now() + 15_000
  let ready = false
  try {
    while (!signal.aborted) {
      if (await Bun.file(launchError).exists()) throw new Error(await fs.readFile(launchError, "utf8"))
      if (failure) throw failure
      if (!ready) {
        ready = !!peer && (await options.registered(peer.pid))
        if (!ready) {
          assert.ok(!connection?.destroyed, "Kitty peer closed before registering the demo")
          assert.ok(Date.now() < deadline, "Timed out opening the Kitty peer or registering its demo")
        }
      }
      await Bun.sleep(30)
    }
  } finally {
    server.close()
    connection?.destroy()
    if (peer?.exitCode === null && peer.signalCode === null) peer.kill("SIGKILL")
    await peer?.exited
    peer?.terminal?.close()
  }
}

// The only host-side child of Kitty: raw terminal I/O and a resize message; no service access.
async function relayTerminal(unix: string) {
  assert.ok(process.stdin.isTTY && process.stdout.isTTY, "The Kitty relay requires a terminal")
  const socket = createConnection(unix)
  const closed = new Promise<void>((resolve, reject) => {
    socket.once("close", () => resolve())
    socket.once("error", reject)
  })
  const wasRaw = process.stdin.isRaw
  const frame = (kind: number, bytes: Buffer) => {
    if (socket.destroyed) return
    if (socket.writableLength + bytes.length + 3 > maxQueue) {
      socket.destroy(new Error("Kitty peer stopped reading terminal input"))
      return
    }
    const header = Buffer.alloc(3)
    header[0] = kind
    header.writeUInt16BE(bytes.length, 1)
    socket.write(Buffer.concat([header, bytes]))
  }
  const resize = () => {
    const size = Buffer.alloc(4)
    size.writeUInt16BE(process.stdout.columns, 0)
    size.writeUInt16BE(process.stdout.rows, 2)
    frame(1, size)
  }
  const input = (bytes: Buffer) => {
    for (let offset = 0; offset < bytes.length && !socket.destroyed; offset += maxInput)
      frame(0, bytes.subarray(offset, offset + maxInput))
  }
  try {
    process.stdin.setRawMode(true)
    // Queue size first, then allow keyboard input. pipe applies output backpressure.
    resize()
    socket.pipe(process.stdout, { end: false })
    process.stdout.on("resize", resize)
    process.stdin.on("data", input)
    await closed
  } finally {
    process.stdin.off("data", input)
    process.stdin.pause()
    process.stdin.setRawMode(wasRaw)
    process.stdout.off("resize", resize)
    socket.destroy()
  }
}

if (import.meta.main) await relayTerminal(process.argv[2])
