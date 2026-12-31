export * as OpmLoaderBackup from "./opm-loader-backup"

import { Service, type VerifiedOwner } from "@opencode/client/effect/service"
import { Effect, FileSystem } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto"

const PATH = "/api/internal/opm/loader-backup"
const INSTANCE = "x-opm-instance"
const NONCE = "x-opm-backup-nonce"
const PROOF = "x-opm-backup-proof"

export type Result = "acknowledged-not-saved" | "unsupported" | "unverified-owner" | "refused" | "timed-out"

/** Only the original ready owner may acknowledge; this never saves a backup or authorizes a stop. */
export function request(options: { readonly file: string; readonly expected: VerifiedOwner }) {
  return Effect.gen(function* (): Effect.fn.Return<Result, never, FileSystem.FileSystem> {
    if (options.expected.info.mode !== "opm") return "unsupported"
    const verify = Service.inspectVerified(options).pipe(Effect.orElseSucceed(() => undefined))
    const owner = yield* verify
    if (owner?.state !== "ready") return "unverified-owner"
    const id = owner.info.id
    const password = owner.info.password
    const nonce = randomUUID()
    const result = yield* Effect.tryPromise({
      try: async (signal): Promise<Result> => {
        const response = await fetch(new URL(PATH, owner.endpoint.url), {
          method: "POST",
          redirect: "error",
          signal,
          headers: { [INSTANCE]: id, [NONCE]: nonce, [PROOF]: sign(password, "request", id, nonce) },
        })
        void response.body?.cancel().catch(() => undefined)
        if (response.status === 404) return "unsupported"
        if (response.status === 409) return "unverified-owner"
        if (
          response.status === 204 &&
          matches(response.headers.get(PROOF), sign(password, "acknowledged-not-saved", id, nonce))
        )
          return "acknowledged-not-saved"
        return "refused"
      },
      catch: () => "refused" as const,
    }).pipe(Effect.orElseSucceed(() => "refused" as const))
    if (result !== "acknowledged-not-saved") return result
    return (yield* verify)?.state === "ready" ? result : "unverified-owner"
  }).pipe(Effect.timeoutOrElse({ duration: "2 seconds", orElse: () => Effect.succeed("timed-out" as const) }))
}

/** Install this private transform only on the managed OPM listener. No database, loader, or filesystem work. */
export function handler(options: { readonly instanceID: string; readonly password: string }) {
  return <E, R>(app: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest
      const url = new URL(request.url, "http://localhost")
      if (url.pathname !== PATH) return yield* app
      if (request.method !== "POST" || url.search) return HttpServerResponse.empty({ status: 404 })
      const id = request.headers[INSTANCE]
      const nonce = request.headers[NONCE]
      if (
        !id ||
        !nonce ||
        !/^[0-9a-f-]{36}$/.test(nonce) ||
        !matches(request.headers[PROOF], sign(options.password, "request", id, nonce))
      )
        return HttpServerResponse.empty({ status: 401 })
      if (id !== options.instanceID) return HttpServerResponse.empty({ status: 409 })
      return HttpServerResponse.empty({
        status: 204,
        headers: { "cache-control": "no-store", [PROOF]: sign(options.password, "acknowledged-not-saved", id, nonce) },
      })
    })
}

// Use the existing service credential without forwarding it in the private request. Separate the
// proofs so a responder cannot acknowledge by reflecting the original authenticated request.
function sign(password: string, action: "request" | "acknowledged-not-saved", id: string, nonce: string) {
  return createHmac("sha256", password)
    .update(JSON.stringify(["opm-loader-backup-v1", action, id, nonce]))
    .digest("hex")
}

function matches(received: string | null | undefined, expected: string) {
  return !!received && /^[0-9a-f]{64}$/.test(received) && timingSafeEqual(Buffer.from(received), Buffer.from(expected))
}
