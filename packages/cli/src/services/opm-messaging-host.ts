import { listenOpmMessaging, type OpmPeer } from "./opm-messaging-transport"

export type OpmMessagingSetup = (
  host:
    | { readonly target: "service"; onTerminal(handler: (peer: OpmPeer) => void): void }
    | {
        readonly target: "terminal"
        readonly peer: OpmPeer
        onSession(handler: (id: string | undefined) => void): void
      },
) => void

export function startServiceMessaging(setup: OpmMessagingSetup, options: { instanceID: string; password: string }) {
  let accept: ((peer: OpmPeer) => void) | undefined
  setup({
    target: "service",
    onTerminal(handler) {
      if (accept || typeof handler !== "function") throw new Error("Expected one OPM terminal connection handler.")
      accept = handler
    },
  })
  if (!accept) throw new Error("OPM service messaging did not install a connection handler.")
  return listenOpmMessaging({ ...options, onPeer: accept })
}

export function attachTerminalMessaging(setup: OpmMessagingSetup, peer: OpmPeer, initialSession?: string) {
  const listeners = new Set<(id: string | undefined) => void>()
  let session = initialSession
  let closed = false
  peer.onClose(() => {
    closed = true
    listeners.clear()
  })
  setup({
    target: "terminal",
    peer,
    onSession(handler) {
      if (closed) return
      handler(session)
      listeners.add(handler)
    },
  })
  if (closed) throw new Error("OPM terminal messaging closed during setup.")
  return (id: string | undefined) => {
    if (closed || id === session) return
    session = id
    try {
      for (const notify of listeners) notify(id)
    } catch {
      // A failed foreground update must not leave this terminal advertising its previous session.
      peer.close()
    }
  }
}
