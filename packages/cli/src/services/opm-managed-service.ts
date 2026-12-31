export * as OpmManagedService from "./opm-managed-service"

import { Service, type EnsureOptions, type VerifiedOwner } from "@opencode/client/effect/service"
import { Effect } from "effect"
import { OPENCODE_VERSION } from "../version"
import type { ServerProcess } from "../server-process"
import { OpmBootstrapProgress } from "./opm-bootstrap-progress"

type Location = { readonly file: string }
export type Options = EnsureOptions &
  Location & {
    readonly command: ReadonlyArray<string>
    readonly onProgress?: (message: string) => void
  }
export type LoaderSelection = ServerProcess.LoaderSelection

/** Separate a verified conflict (safe to show) from an ambiguous registration (failed Effect). */
export const inspect = Effect.fn("cli.opm-managed-service.inspect")(function* (options: Location) {
  const owner = yield* Service.inspectVerified(options)
  if (owner === undefined) return { type: "missing" } as const
  if (owner.info.mode !== "opm" || owner.info.version !== OPENCODE_VERSION) return { type: "conflict", owner } as const
  return { type: "opm", owner } as const
})

export const ensure = Effect.fn("cli.opm-managed-service.ensure")(function* (
  options: Options,
  loader?: LoaderSelection,
  recruitment?: { readonly requireRecruitment: boolean },
) {
  const { ServerProcess } = yield* Effect.promise(() => import("../server-process"))
  return yield* Service.ensureVerified({
    ...options,
    version: OPENCODE_VERSION,
    mode: "opm",
    loaderFingerprint: loader?.fingerprint,
    env: { ...options.env, ...ServerProcess.loaderEnvironment(loader) },
    requireRecruitment: recruitment?.requireRecruitment,
    bootstrapProgress: options.onProgress && OpmBootstrapProgress.observe(options.onProgress),
  })
})

export const reconnect = Effect.fn("cli.opm-managed-service.reconnect")(function* (
  options: Location,
  expected: VerifiedOwner,
) {
  const owner = yield* Service.inspectVerified({ file: options.file, expected })
  if (owner?.state !== "ready") return yield* Effect.fail(new Error("The verified OPM background service is not ready"))
  return owner.endpoint
})

/** Partial snapshot only: active foreground session drains, not open clients, jobs or terminals. */
export const activeSessions = Effect.fn("cli.opm-managed-service.activeSessions")(function* (
  options: Location,
  expected: VerifiedOwner,
) {
  const target = { file: options.file, expected }
  const owner = yield* Service.inspectVerified(target)
  if (owner?.state !== "ready") return undefined
  const { OpenCode } = yield* Effect.promise(() => import("@opencode/client/promise"))
  const client = OpenCode.make({ baseUrl: owner.endpoint.url, headers: Service.headers(owner.endpoint) })
  const count = yield* Effect.tryPromise(async () => {
    const sessions = await client.session.active({ signal: AbortSignal.timeout(2_000) })
    return Object.keys(sessions).length
  }).pipe(Effect.orElseSucceed(() => undefined))
  yield* Service.inspectVerified(target)
  return count
})

export function stopConfirmed(options: Location, expected: VerifiedOwner) {
  return Service.stopVerified({ file: options.file, expected })
}
