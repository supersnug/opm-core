import type { OpenCodeClient, OpenCodeEvent } from "@opencode/client"
import { createClientConnection, createPersistentPtyClient } from "@opencode/client/solid"
import { createGlobalEmitter } from "@solid-primitives/event-bus"
import { onCleanup } from "solid-js"
import { createSimpleContext } from "./helper"
import { createMediaCache } from "../util/media"
import { useLog } from "./log"

type Connection = { api: OpenCodeClient; url?: string; headers?: Record<string, string> }
type ManagedService = {
  reconnect: (signal: AbortSignal) => Promise<Connection>
  streamOwner?: (signal: AbortSignal) => Promise<Connection & { verify: (signal: AbortSignal) => Promise<void> }>
  restart: () => Promise<void>
}

type ClientEventMap = { [Type in OpenCodeEvent["type"]]: Extract<OpenCodeEvent, { type: Type }> }

export const {
  use: useClient,
  provider: ClientProvider,
  context: ClientContext,
} = createSimpleContext({
  name: "Client",
  init: (props: { api: OpenCodeClient; url?: string; headers?: Record<string, string>; service?: ManagedService }) => {
    const log = useLog({ component: "client" })
    const service = props.service
    const events = createGlobalEmitter<ClientEventMap>()
    let api = props.api
    let url = props.url
    let headers = props.headers
    let persistentPty = url ? createPersistentPtyClient(api, { url }) : undefined
    const media = createMediaCache(() => api)
    const update = (next: Connection) => {
      api = next.api
      if (next.url) url = next.url
      headers = next.headers
      if (url) persistentPty = createPersistentPtyClient(api, { url })
      return api
    }
    const streamOwner = service?.streamOwner

    const connection = createClientConnection(api, {
      reconnect: service && !streamOwner ? async (signal) => update(await service.reconnect(signal)) : undefined,
      resolveStream: streamOwner
        ? async (signal) => {
            const next = await streamOwner(signal)
            return {
              api: next.api,
              admit: async (signal) => {
                await next.verify(signal)
                if (!signal.aborted) update(next)
              },
            }
          }
        : undefined,
      onEvent(event) {
        events.emit(event.type, event)
      },
      log,
    })

    onCleanup(() => {
      events.clear()
    })

    return {
      get api() {
        return api
      },
      get url() {
        return url
      },
      get headers() {
        return headers
      },
      get persistentPty() {
        if (!persistentPty) throw new Error("Persistent terminal server endpoint is unavailable")
        return persistentPty
      },
      event: {
        on: events.on,
        listen: events.listen,
      },
      connection,
      media,
      restart: service?.restart,
    }
  },
})
