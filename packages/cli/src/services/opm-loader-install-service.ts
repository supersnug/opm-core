export * as OpmLoaderInstallService from "./opm-loader-install-service"

import { Service, type VerifiedOwner } from "@opencode/client/effect/service"
import { Effect, type FileSystem } from "effect"
import { requireInteractive } from "../ui/prompt"
import { OpmManagedService } from "./opm-managed-service"

type Location = { readonly file: string }
type OpmSnapshot = { readonly type: "opm"; readonly owner: VerifiedOwner }
type PassiveSnapshot = { readonly type: "missing" } | { readonly type: "stock"; readonly owner: VerifiedOwner }
export type Snapshot = OpmSnapshot | PassiveSnapshot
export type Choice = "quit" | "stop"

/** Validate flags before backup or service inspection. A single flag matters only for a verified OPM owner. */
export const explicitChoice = Effect.fn("cli.opm-loader-install-service.explicitChoice")(function* (flags: {
  readonly stop?: boolean
  readonly quit?: boolean
}) {
  if (flags.stop && flags.quit) return yield* Effect.fail(new Error("--stop and --quit cannot be used together"))
  return flags.stop ? ("stop" as const) : flags.quit ? ("quit" as const) : undefined
})

export const inspect = Effect.fn("cli.opm-loader-install-service.inspect")(function* (
  location: Location,
): Effect.fn.Return<Snapshot, Error, FileSystem.FileSystem> {
  const owner = yield* Service.inspectVerified(location)
  if (!owner) return { type: "missing" }
  // Installing does not attempt to connect to or reuse the running loader. Version and fingerprint
  // mismatches (including a missing fingerprint on older OPM services) do not make the owner stock.
  if (owner.info.mode === "opm") return { type: "opm", owner }
  if (owner.info.loaderFingerprint)
    return yield* Effect.fail(new Error("Cannot determine the background service mode from its registration"))
  return { type: "stock", owner }
})

/** Call after backup and outside the launch locks. This function never mutates service state. */
export const decide = Effect.fn("cli.opm-loader-install-service.decide")(function* (
  snapshot: Snapshot,
  explicit?: Choice,
) {
  if (snapshot.type !== "opm") return "proceed" as const
  if (explicit) return explicit
  yield* requireInteractive("A verified OPM background service is running. Use --stop or --quit without a terminal.")
  const { select } = yield* Effect.promise(() => import("@clack/prompts"))
  const selected = yield* Effect.tryPromise({
    try: (signal) =>
      select<Choice>({
        message: `Stop the OPM background service (PID ${snapshot.owner.info.pid})? Stopping can interrupt active work and disconnect clients.`,
        initialValue: "quit",
        options: [
          { value: "quit", label: "Quit" },
          { value: "stop", label: "Stop service and install" },
        ],
        signal,
      }),
    catch: (cause) => new Error("Cannot ask whether to stop the OPM background service", { cause }),
  })
  return selected === "stop" ? "stop" : "quit"
})

/** Call under launch exclusion with the exact snapshot that was shown or approved. Never starts a service. */
export function stopConfirmed(location: Location, snapshot: OpmSnapshot) {
  return OpmManagedService.stopConfirmed(location, snapshot.owner)
}

/** Recheck missing/stock ownership under launch exclusion before mutation. After a stop expect missing. */
export const assertInstallable = Effect.fn("cli.opm-loader-install-service.assertInstallable")(function* (
  location: Location,
  expected: PassiveSnapshot,
) {
  const owner = yield* Service.inspectVerified({
    file: location.file,
    expected: expected.type === "stock" ? expected.owner : undefined,
  })
  if (expected.type === "missing" && owner)
    return yield* Effect.fail(new Error("A background service registered during OPM install; run opm install again"))
})
