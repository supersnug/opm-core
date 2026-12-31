import { EffectFlock } from "@opencode/util/effect-flock"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Effect, Scope } from "effect"
import path from "node:path"

const flockLayer = LayerNode.compile(EffectFlock.node)

function withRegistrationLock<A, E, R>(file: string, phase: "launch" | "bootstrap", body: Effect.Effect<A, E, R>) {
  const acquire = Effect.gen(function* () {
    const flock = yield* EffectFlock.Service
    yield* flock.acquire(`opm-${phase}:${path.basename(file)}`, path.join(path.dirname(file), "locks"), {
      timeoutMs: 130_000,
      // The detached child may still be evaluating a loader even when it stops making progress.
      // Never admit a second bootstrap just because its predecessor's heartbeat is missing.
      staleMs: phase === "bootstrap" ? Infinity : undefined,
    })
  }).pipe(
    Effect.provide(flockLayer),
    Effect.mapError((cause) => new Error(`Cannot acquire OPM ${phase} coordination for the local service`, { cause })),
  )
  // Registration's watcher belongs to the server scope, not to the short-lived lock scope.
  return Effect.scopedWith((scope) => Effect.andThen(Effect.provideService(acquire, Scope.Scope, scope), body))
}

/** Caller-side election, including a confirmed stop and replacement when requested. */
export function withOpmLaunchLock<A, E, R>(file: string, body: Effect.Effect<A, E, R>) {
  return withRegistrationLock(file, "launch", body)
}

/** Detached service-side exclusion until registration is published (or bootstrap fails). */
export function withOpmBootstrapLock<A, E, R>(file: string, body: Effect.Effect<A, E, R>) {
  return withRegistrationLock(file, "bootstrap", body)
}
