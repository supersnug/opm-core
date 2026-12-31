import { describe, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { createConnection, createServer, type Socket } from "node:net"
import { connectOpmMessaging, listenOpmMessaging, type OpmPeer } from "../src/services/opm-messaging-transport"
import { attachTerminalMessaging, type OpmMessagingSetup } from "../src/services/opm-messaging-host"

function owner() {
  return { instanceID: randomUUID(), password: randomUUID() }
}

function path(instanceID: string) {
  return `\0opencode-opm-v1-${instanceID}`
}

// Abstract Unix addresses are a Linux capability.
describe.skipIf(process.platform !== "linux")("private OPM transport", () => {
  test("reapplying terminal setup advertises only the latest session on the replacement peer", async () => {
    const older = owner()
    const newer = owner()
    const first = Promise.withResolvers<OpmPeer>()
    const latest = Promise.withResolvers<string>()
    const messages: string[] = []
    const original = await listenOpmMessaging({ ...older, onPeer: first.resolve })
    const replacement = await listenOpmMessaging({
      ...newer,
      onPeer: (peer) =>
        peer.onMessage((message) => {
          messages.push(message)
          if (message === "session:latest") latest.resolve(message)
        }),
    })
    try {
      const setup: OpmMessagingSetup = (host) => {
        if (host.target === "terminal") host.onSession((id) => host.peer.send(`session:${id ?? "none"}`))
      }
      const previous = await connectOpmMessaging(older)
      const previousServer = await first.promise
      const closed = Promise.withResolvers<void>()
      previousServer.onClose(closed.resolve)
      const selectPrevious = attachTerminalMessaging(setup, previous)
      selectPrevious("old")
      previous.send("old request")
      previous.close()
      await closed.promise

      const next = await connectOpmMessaging(newer)
      const selectNext = attachTerminalMessaging(setup, next, "latest")
      selectPrevious("not replayed")
      selectNext("latest")
      expect(await latest.promise).toBe("session:latest")
      expect(messages).toEqual(["session:latest"])
      expect(() => attachTerminalMessaging(setup, previous)).toThrow("closed during setup")
    } finally {
      original.close()
      replacement.close()
    }
  })

  test("delivers initial frames and preserves UTF-8, boundaries and order in both directions", async () => {
    const target = owner()
    const text = ["", "\0\r\n", "\uFEFF🌍界".repeat(32_768), "last"]
    const listener = await listenOpmMessaging({
      ...target,
      onPeer(peer) {
        peer.send("ready")
        peer.send("now")
        peer.onMessage((message) => peer.send(message))
      },
    })
    try {
      const peer = await connectOpmMessaging(target)
      const received: string[] = []
      const done = Promise.withResolvers<void>()
      const off = peer.onMessage((message) => {
        received.push(message)
        if (received.length === text.length + 2) done.resolve()
      })
      for (const message of text) peer.send(message)
      await done.promise
      off()
      expect(received).toEqual(["ready", "now", ...text])
    } finally {
      listener.close()
    }
  })

  test("requires the exact instance and valid client proof before accepting a peer", async () => {
    const target = owner()
    const accepted: OpmPeer[] = []
    const listener = await listenOpmMessaging({ ...target, onPeer: (peer) => accepted.push(peer) })
    try {
      await expect(listenOpmMessaging({ ...target, onPeer() {} })).rejects.toMatchObject({ code: "unavailable" })
      await expect(connectOpmMessaging({ ...target, instanceID: randomUUID() })).rejects.toMatchObject({
        code: "unavailable",
      })
      await expect(connectOpmMessaging({ ...target, password: randomUUID() })).rejects.toMatchObject({
        code: "authentication",
      })
      expect(accepted).toHaveLength(0)
      const peer = await connectOpmMessaging(target)
      expect(accepted).toHaveLength(1)
      peer.close()
    } finally {
      listener.close()
    }
  })

  test("rejects an oversized incoming handshake before allocating the announced payload", async () => {
    const target = owner()
    const accepted: OpmPeer[] = []
    const listener = await listenOpmMessaging({ ...target, onPeer: (peer) => accepted.push(peer) })
    const socket = createConnection(path(target.instanceID))
    try {
      await once(socket, "data")
      const closed = once(socket, "close")
      socket.write(Buffer.from([255, 255, 255, 255]))
      await closed
      expect(accepted).toBeEmpty()
    } finally {
      socket.destroy()
      listener.close()
    }
  })

  test("terminal requires a service proof distinct from its own and never transmits the credential", async () => {
    const target = owner()
    const response = Promise.withResolvers<Buffer>()
    const server = createServer((socket) => {
      // Split one challenge across writes and reflect a structurally valid but wrong-role proof.
      socket.write(Buffer.from([0, 0]))
      socket.write(Buffer.concat([Buffer.from([0, 32]), Buffer.alloc(32, 1)]))
      let received = Buffer.alloc(0)
      socket.on("data", (chunk) => {
        received = Buffer.concat([received, chunk])
        if (received.length !== 68) return
        response.resolve(received)
        socket.end(Buffer.concat([Buffer.from([0, 0, 0, 32]), received.subarray(36)]))
      })
    })
    server.listen(path(target.instanceID))
    await once(server, "listening")
    try {
      await expect(connectOpmMessaging(target)).rejects.toMatchObject({ code: "authentication" })
      expect((await response.promise).includes(Buffer.from(target.password))).toBe(false)
    } finally {
      server.close()
    }
  })

  test("bounds outgoing frames and queued writes before accepting another send", async () => {
    const target = owner()
    const listener = await listenOpmMessaging({ ...target, onPeer: (peer) => peer.onMessage(() => {}) })
    try {
      const peer = await connectOpmMessaging(target)
      const frame = "界".repeat(349_525)
      expect(() => peer.send(frame + "界")).toThrow("frame")
      // The two full frames plus their length headers exceed the per-peer write budget.
      peer.send(frame)
      expect(() => peer.send(frame)).toThrow("backpressure")
    } finally {
      listener.close()
    }
  })

  test("listener shutdown closes pending handshakes and active sockets only for its own instance", async () => {
    const first = owner()
    const second = owner()
    const a = await listenOpmMessaging({ ...first, onPeer() {} })
    const b = await listenOpmMessaging({ ...second, onPeer: (peer) => peer.onMessage(peer.send) })
    const halfOpen = createConnection(path(first.instanceID))
    try {
      await once(halfOpen, "data")
      const peer = await connectOpmMessaging(first)
      const closed = Promise.withResolvers<void>()
      peer.onClose(closed.resolve)
      const pendingClosed = once(halfOpen, "close")
      a.close()
      await Promise.all([closed.promise, pendingClosed])
      expect(() => peer.send("after close")).toThrow("closed")
      await expect(connectOpmMessaging(first)).rejects.toMatchObject({ code: "unavailable" })
      const other = await connectOpmMessaging(second)
      const echo = Promise.withResolvers<string>()
      other.onMessage(echo.resolve)
      other.send("independent")
      expect(await echo.promise).toBe("independent")
    } finally {
      halfOpen.destroy()
      a.close()
      b.close()
    }
  })

  test("aborting a pending connection closes its socket before peer delivery", async () => {
    const target = owner()
    const server = createServer()
    server.listen(path(target.instanceID))
    await once(server, "listening")
    try {
      const accepted = once(server, "connection")
      const ac = new AbortController()
      const pending = connectOpmMessaging({ ...target, signal: ac.signal })
      const [socket] = (await accepted) as [Socket]
      const closed = once(socket, "close")
      socket.resume()
      ac.abort()
      await expect(pending).rejects.toMatchObject({ code: "aborted" })
      await closed
    } finally {
      server.close()
    }
  })
})
