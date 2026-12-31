import { isUtf8 } from "node:buffer"
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import { createServer, Socket } from "node:net"

export type OpmPeer = {
  send(message: string): void
  onMessage(handler: (message: string) => void): () => void
  onClose(handler: () => void): () => void
  close(): void
}

type Owner = { instanceID: string; password: string }
type Role = "service" | "terminal"
type Code = "unavailable" | "authentication" | "timeout" | "aborted" | "closed" | "frame" | "backpressure"

class OpmTransportError extends Error {
  constructor(readonly code: Code) {
    super(`OPM messaging: ${code}`)
    this.name = "OpmTransportError"
  }
}

const maxFrame = 1024 * 1024
const maxBuffered = 2 * maxFrame
const maxPending = 256

function address(owner: Owner) {
  if (process.platform !== "linux") throw new OpmTransportError("unavailable")
  if (!owner.password || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(owner.instanceID))
    throw new OpmTransportError("authentication")
  return `\0opencode-opm-v1-${owner.instanceID}`
}

export async function listenOpmMessaging(options: Owner & { onPeer(peer: OpmPeer): void }): Promise<{ close(): void }> {
  const path = address(options)
  const sockets = new Set<Socket>()
  let closed = false
  const server = createServer((socket) => {
    if (closed || sockets.size >= 128) {
      socket.destroy()
      return
    }
    sockets.add(socket)
    socket.once("close", () => sockets.delete(socket))
    attach(socket, options, "service", options.onPeer)
  })
  function close() {
    if (closed) return
    closed = true
    server.close()
    for (const socket of sockets) socket.destroy()
  }
  try {
    await new Promise<void>((resolve, reject) => {
      server.on("error", () => {
        reject(new OpmTransportError("unavailable"))
        close()
      })
      server.listen(path, resolve)
    })
  } catch {
    close()
    throw new OpmTransportError("unavailable")
  }
  return { close }
}

export async function connectOpmMessaging(options: Owner & { signal?: AbortSignal }): Promise<OpmPeer> {
  const path = address(options)
  if (options.signal?.aborted) throw new OpmTransportError("aborted")
  return new Promise<OpmPeer>((resolve, reject) => {
    const socket = new Socket()
    attach(socket, options, "terminal", resolve, reject)
    try {
      socket.connect(path)
    } catch {
      socket.destroy()
      reject(new OpmTransportError("unavailable"))
    }
  })
}

// Both sides sign the exact instance and the same fixed-width transcript, under distinct role labels.
function proof(owner: Owner, role: Role, service: Buffer, terminal: Buffer) {
  return createHmac("sha256", owner.password)
    .update(`opencode-opm-v1\0${role}\0${owner.instanceID}\0`)
    .update(service)
    .update(terminal)
    .digest()
}

function attach(
  socket: Socket,
  owner: Owner & { signal?: AbortSignal },
  role: Role,
  ready: (peer: OpmPeer) => void,
  failed?: (error: OpmTransportError) => void,
) {
  const nonce = randomBytes(32)
  const messages = new Set<(message: string) => void>()
  const closes = new Set<() => void>()
  const inbox: string[] = []
  let inboxBytes = 0
  let subscribed = false
  let pending = 0
  let pendingBytes = 0
  let closed = false
  let authenticated = false
  let expected: Buffer | undefined
  let length: number | undefined

  const timer = setTimeout(() => stop("timeout"), 3000)
  const abort = () => stop("aborted")
  owner.signal?.addEventListener("abort", abort, { once: true })
  function stop(code: Code) {
    if (closed) return
    closed = true
    clearTimeout(timer)
    owner.signal?.removeEventListener("abort", abort)
    socket.destroy()
    if (!authenticated) failed?.(new OpmTransportError(code))
    messages.clear()
    for (const handler of closes) {
      try {
        handler()
      } catch {
        // One consumer cannot prevent the remaining close notifications.
      }
    }
    closes.clear()
  }

  function write(body: string | Buffer) {
    if (closed || socket.destroyed) throw new OpmTransportError("closed")
    const size = Buffer.byteLength(body)
    if (size > maxFrame) throw new OpmTransportError("frame")
    if (pending >= maxPending || pendingBytes + size + 4 > maxBuffered) throw new OpmTransportError("backpressure")
    const frame = Buffer.allocUnsafe(size + 4)
    frame.writeUInt32BE(size)
    if (typeof body === "string") frame.write(body, 4)
    else body.copy(frame, 4)
    pending++
    pendingBytes += frame.length
    socket.write(frame, (error) => {
      pending--
      pendingBytes -= frame.length
      if (error) stop("closed")
    })
  }

  const peer: OpmPeer = {
    send(message) {
      if (typeof message !== "string") throw new OpmTransportError("frame")
      write(message)
    },
    close: () => stop("closed"),
    onClose(handler) {
      if (closed || socket.destroyed) handler()
      else closes.add(handler)
      return () => closes.delete(handler)
    },
    onMessage(handler) {
      if (!closed) messages.add(handler)
      // A proof, application data and EOF can all precede the first subscription.
      if (!subscribed) {
        subscribed = true
        const initial = inbox.splice(0)
        inboxBytes = 0
        for (const message of initial) handler(message)
      }
      return () => messages.delete(handler)
    },
  }

  function receive(frame: Buffer) {
    if (authenticated) {
      if (!isUtf8(frame)) throw new OpmTransportError("frame")
      if (subscribed) {
        const message = frame.toString("utf8")
        for (const handler of messages) handler(message)
        return
      }
      inboxBytes += frame.length + 4
      if (inboxBytes > maxBuffered || inbox.length >= maxPending) throw new OpmTransportError("backpressure")
      inbox.push(frame.toString("utf8"))
      return
    }
    if (role === "service") {
      if (frame.length !== 64) throw new OpmTransportError("authentication")
      const terminal = frame.subarray(0, 32)
      if (!timingSafeEqual(frame.subarray(32), proof(owner, "terminal", nonce, terminal)))
        throw new OpmTransportError("authentication")
      write(proof(owner, "service", nonce, terminal))
    } else if (!expected) {
      if (frame.length !== 32) throw new OpmTransportError("authentication")
      expected = proof(owner, "service", frame, nonce)
      write(Buffer.concat([nonce, proof(owner, "terminal", frame, nonce)]))
      return
    } else if (frame.length !== expected.length || !timingSafeEqual(frame, expected)) {
      throw new OpmTransportError("authentication")
    }
    authenticated = true
    clearTimeout(timer)
    ready(peer)
  }

  socket.on("error", () => stop("unavailable"))
  socket.once("close", () => stop(authenticated ? "closed" : "authentication"))
  socket.once("end", () => stop(authenticated ? "closed" : "authentication"))
  socket.on("readable", () => {
    try {
      while (!closed && !socket.destroyed) {
        if (length === undefined) {
          const header: Buffer | null = socket.read(4)
          if (!header) return
          if (header.length !== 4) throw new OpmTransportError("frame")
          length = header.readUInt32BE()
          if (length > (authenticated ? maxFrame : 64)) throw new OpmTransportError("frame")
        }
        const frame: Buffer | null = length === 0 ? Buffer.alloc(0) : socket.read(length)
        if (!frame) return
        if (frame.length !== length) throw new OpmTransportError("frame")
        length = undefined
        receive(frame)
      }
    } catch (error) {
      stop(error instanceof OpmTransportError ? error.code : "closed")
    }
  })
  if (role === "service") write(nonce)
}
