import { Effect, FileSystem, Option, Schedule, Schema } from "effect"
import { networkInterfaces } from "node:os"
import type { DiscoverOptions, Endpoint, EnsureOptions, StopOptions } from "../service.js"
import {
  contenderFinished,
  contenderPool,
  spawnServiceContender,
  type ContenderProgress,
} from "../service-contender.js"
import { defaultEnsureTiming, ensureTiming, type EnsureTiming } from "../service-timing.js"
import { matchesVersion } from "../service-version.js"
import { PtyHandoff } from "../pty-handoff.js"
import { decide, fallback, headers, probeResult, same } from "../service-probe.js"

export * from "../service.js"
export { headers }
/** Contents of the local service registration file. */
export type Info = typeof Info.Type

// Find, start, and stop the local opencode background service.
//
// The service daemon advertises itself through a registration file in the
// user's state directory: url, pid, version, and the private password, with
// 0600 permissions. That file is the complete discovery contract — reading it
// is all a client needs to connect. The daemon's own configuration (port,
// persisted password) is CLI-owned and never read here.

// Read-only lookup: registration file plus health check and version gate.
// Never spawns; escalation to ensure() is the caller's policy.
/** Discover a healthy, compatible local service without starting one. */
export const discover = Effect.fn("service.discover")(function* (options: DiscoverOptions = {}) {
  const found = (yield* registered(options.file)).service
  if (found?.state !== "ready") return undefined
  if (!found.compatible) return undefined
  if (!matchesVersion(found.version, options)) return undefined
  return found.endpoint
})

/** Recognize an authenticated compatible service bound to an expected URL, including while it starts or fails. */
export const incumbent = Effect.fn("service.incumbent")(function* (
  options: DiscoverOptions & { readonly url: string },
) {
  const info = yield* read(options.file)
  if (info === undefined) return undefined
  const found = (yield* Effect.promise(() => probeResult({ ...info, url: options.url }))).service
  if (!found?.compatible) return undefined
  if (!matchesVersion(found.version, options)) return undefined
  return { endpoint: found.endpoint, state: found.state }
})

// Idempotent ensure-running: reuses a healthy compatible server, replaces a
// version-mismatched one, and otherwise spawns small contenders until a server
// becomes discoverable. A contender is never killed merely for slow startup.
/** Ensure a healthy, compatible local service is running. */
export const ensure = Effect.fn("service.ensure")(function* (options: EnsureOptions = {}) {
  const timing = ensureTiming(options)
  const pool = contenderPool(timing)
  let timeouts: { readonly info: Info; readonly count: number } | undefined
  let announced = false
  const announce = (reason: "missing" | "version-mismatch", previousVersion?: string) =>
    Effect.sync(() => {
      if (announced) return
      announced = true
      options.onStart?.(reason, previousVersion)
    })
  const found = yield* Effect.gen(function* () {
    const registration = yield* registered(options.file, timing.requestTimeout)
    const info = registration.info
    const service = registration.service
    if (registration.timedOut && info !== undefined) {
      timeouts = {
        info,
        count: timeouts !== undefined && same(timeouts.info, info) ? timeouts.count + 1 : 1,
      }
      if (timeouts.count >= 3) {
        yield* announce("missing")
        yield* Effect.logWarning("Background service is unresponsive; recovery cannot preserve persistent terminals")
        yield* Effect.tryPromise(() => PtyHandoff.clear(options.file ?? fallback()))
        yield* terminate(info, options, timing)
        pool.evict(info.pid)
        pool.recruitNow()
        timeouts = undefined
      }
    } else timeouts = undefined
    if (service !== undefined) {
      pool.serviceAnswered()
      const decision = decide(service, options)
      if (decision._tag === "fail") return yield* Effect.fail(decision.error)
      if (decision._tag === "reuse") {
        yield* Effect.tryPromise(() => PtyHandoff.complete(options.file ?? fallback(), service.info))
        return Option.some(service)
      }
      if (decision._tag === "replace") {
        yield* announce("version-mismatch", service.version)
        if (service.state !== "ready")
          yield* Effect.logWarning("Background service is not ready; replacement cannot preserve persistent terminals")
        yield* stop({ file: options.file, pty: decision.pty }).pipe(Effect.ignore)
        pool.evict(service.info.pid)
      }
      return Option.none()
    }

    const failed = pool.reap()
    if (failed !== undefined) return yield* Effect.fail(failed)
    if (pool.shouldRecruit(info !== undefined)) {
      yield* announce("missing")
      pool.add(yield* spawnContender(options))
    }
    return Option.none()
  }).pipe(
    Effect.repeat({
      until: Option.isSome,
      // Probes run sequentially, so a slow probe stretches each iteration; bound the loop by wall clock
      // like the Promise variant rather than by attempt count.
      schedule: Schedule.spaced(timing.pollInterval).pipe(Schedule.upTo({ duration: timing.promiseTimeout })),
    }),
    Effect.ensuring(Effect.sync(() => pool.releaseAll())),
  )
  if (Option.isNone(found))
    return yield* Effect.fail(pool.failure() ?? new Error("Timed out waiting for the background service to start"))
  return found.value.endpoint
})

const spawnContender = Effect.fnUntraced(function* (options: EnsureOptions, progress?: () => ContenderProgress) {
  const [command, ...args] = options.command ?? ["opencode", "serve", "--service"]
  if (command === undefined) return yield* Effect.fail(new Error("Missing service command"))
  const env = yield* Effect.tryPromise(() => PtyHandoff.environment(options.file ?? fallback(), options.env))
  return yield* Effect.try({
    try: () => spawnServiceContender(command, args, env, progress?.()),
    catch: (cause) => new Error("Failed to start server", { cause }),
  })
})

/** Stop the registered local service. */
export const stop = Effect.fn("service.stop")(function* (options: StopOptions = {}) {
  const info = yield* read(options.file)
  // Terminal handoff is best-effort; it must never keep the old service running.
  yield* Effect.tryPromise(() =>
    options.pty === "handoff" && info !== undefined
      ? PtyHandoff.prepare(options.file ?? fallback(), info, defaultEnsureTiming.requestTimeout)
      : PtyHandoff.clear(options.file ?? fallback()),
  ).pipe(Effect.catch((cause) => Effect.logWarning("Failed to prepare persistent terminals for replacement", cause)))
  if (info !== undefined) yield* terminate(info, options, ensureTiming(options))
})

export const LoaderFingerprint = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u))

/** Schema for the local service registration file. */
export const Info = Schema.Struct({
  id: Schema.optional(Schema.String),
  version: Schema.optional(Schema.String),
  mode: Schema.optional(Schema.Literal("opm")),
  loaderFingerprint: Schema.optional(LoaderFingerprint),
  url: Schema.String,
  pid: Schema.Int.check(Schema.isGreaterThan(0)),
  password: Schema.optional(Schema.String),
})

const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(Info))

/** Snapshot of the authenticated owner. Contains a private credential; never log or render it. */
export type VerifiedOwner = {
  readonly info: Info & { readonly id: string; readonly version: string; readonly password: string }
  readonly endpoint: Endpoint
  readonly state: "ready" | "waiting" | "failed"
}

const readGuarded = Effect.fnUntraced(function* (file: string) {
  const fs = yield* FileSystem.FileSystem
  // Only a missing path allows recruitment. Malformed, unreadable or legacy partial records are ambiguous.
  const text = yield* fs.readFileString(file).pipe(
    Effect.catchIf(
      (e) => e.reason._tag === "NotFound",
      () => Effect.undefined,
    ),
  )
  if (text === undefined) return undefined
  return yield* decode(text).pipe(Effect.mapError(() => new Error("Invalid background service registration")))
})

function unchanged(left: Info | undefined, right: Info) {
  return (
    left !== undefined &&
    same(left, right) &&
    left.mode === right.mode &&
    left.loaderFingerprint === right.loaderFingerprint &&
    left.password === right.password
  )
}

const health = Schema.decodeUnknownOption(Schema.Struct({ pid: Schema.Int, version: Schema.String }))

/** Read-only; returns undefined only for a missing registration. Recheck the file after the health round trip. */
export const inspectVerified = Effect.fn("service.inspectVerified")(function* (options: {
  readonly file: string
  readonly expected?: VerifiedOwner
}): Effect.fn.Return<VerifiedOwner | undefined, Error, FileSystem.FileSystem> {
  const info = yield* readGuarded(options.file)
  if (options.expected && !unchanged(info, options.expected.info))
    return yield* Effect.fail(new Error("Confirmed background service no longer owns the registration"))
  if (!info) return undefined
  const url = URL.parse(info.url)
  if (!info.id || !info.version || !info.password || !url || !isLocalServiceURL(url))
    return yield* Effect.fail(new Error("Cannot verify the local background service registration"))
  const endpoint = { url: info.url, auth: { type: "basic", username: "opencode", password: info.password } } as const
  const unverified = () => new Error(`Cannot verify background service health for PID ${info.pid}`)
  const result = yield* Effect.tryPromise({
    try: async () => {
      const response = await fetch(new URL("/api/info", url), {
        headers: headers(endpoint),
        redirect: "error",
        signal: AbortSignal.timeout(ensureTiming(options).requestTimeout),
      })
      if (response.status !== 200 && response.status !== 500 && response.status !== 503) throw unverified()
      const body = health(await response.json())
      if (Option.isNone(body) || body.value.pid !== info.pid || body.value.version !== info.version) throw unverified()
      process.kill(info.pid, 0)
      return response.status === 200 ? "ready" : response.status === 500 ? "failed" : "waiting"
    },
    catch: unverified,
  })
  if (!unchanged(yield* readGuarded(options.file), info))
    return yield* Effect.fail(new Error("Background service registration changed during inspection"))
  return { info: { ...info, id: info.id, version: info.version, password: info.password }, endpoint, state: result }
})

function isLocalServiceURL(url: URL) {
  if (url.protocol !== "http:" || url.pathname !== "/" || url.username || url.password || url.search || url.hash)
    return false
  const host = url.hostname.replace(/^\[|\]$/g, "")
  return (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host === "0.0.0.0" ||
    host === "::" ||
    Object.values(networkInterfaces()).some((addresses) => addresses?.some((address) => address.address === host))
  )
}

/** Recruit one selected loader only on absence; never enter vanilla recovery or replacement. */
export const ensureVerified = Effect.fn("service.ensureVerified")(function* (
  options: EnsureOptions & {
    readonly mode: "opm"
    readonly version: string
    readonly file: string
    readonly command: ReadonlyArray<string>
    readonly loaderFingerprint?: string
    readonly bootstrapProgress?: () => ContenderProgress
    /** A confirmed replacement must be the live child recruited by this call, not a reusable incumbent. */
    readonly requireRecruitment?: boolean
  },
) {
  const timing = ensureTiming(options)
  const pool = contenderPool(timing)
  let contender: ReturnType<typeof spawnServiceContender> | undefined
  let recruited: VerifiedOwner | undefined
  const found = yield* Effect.gen(function* () {
    const owner = yield* inspectVerified(options)
    if (recruited && !unchanged(owner?.info, recruited.info))
      return yield* Effect.fail(new Error("The recruited OPM background service no longer owns the registration"))
    if (owner !== undefined) {
      if (owner.info.mode !== options.mode || owner.info.version !== options.version)
        return yield* Effect.fail(new Error("The registered background service is not the requested OPM service"))
      if (
        owner.info.loaderFingerprint === undefined ||
        (options.loaderFingerprint !== undefined && owner.info.loaderFingerprint !== options.loaderFingerprint)
      )
        return yield* Effect.fail(new Error("The registered OPM background service has a different loader identity"))
      if (options.requireRecruitment) {
        if (
          !contender ||
          contender.child.pid !== owner.info.pid ||
          contender.child.exitCode !== null ||
          contender.child.signalCode !== null ||
          contenderFinished(contender)
        )
          return yield* Effect.fail(new Error("The registered OPM background service was not recruited by this launch"))
        recruited ??= owner
      }
      if (owner.state === "failed") return yield* Effect.fail(new Error("OPM background service failed to start"))
      return owner.state === "ready" ? Option.some(owner) : Option.none()
    }
    if (options.loaderFingerprint === undefined)
      return yield* Effect.fail(new Error("Starting an OPM background service requires a selected loader"))
    const failure = pool.reap()
    if (failure !== undefined) return yield* Effect.fail(failure)
    if (contender !== undefined && contenderFinished(contender)) {
      // The first probe could precede a competing owner's registration by one poll.
      if ((yield* readGuarded(options.file)) === undefined)
        return yield* Effect.fail(new Error("OPM background service exited before registering"))
    }
    if (contender === undefined) {
      options.onStart?.("missing")
      contender = yield* spawnContender(options, options.bootstrapProgress)
      pool.add(contender)
    }
    return Option.none()
  }).pipe(
    Effect.repeat({
      until: Option.isSome,
      schedule: Schedule.spaced(timing.pollInterval).pipe(Schedule.upTo({ duration: timing.promiseTimeout })),
    }),
    Effect.ensuring(Effect.sync(() => pool.releaseAll())),
  )
  if (Option.isNone(found))
    return yield* Effect.fail(pool.failure() ?? new Error("Timed out waiting for the OPM background service"))
  return found.value
})

/** Gracefully stop only the instance previously inspected and confirmed by the caller. */
export const stopVerified = Effect.fn("service.stopVerified")(function* (options: {
  readonly file: string
  readonly expected: VerifiedOwner
}) {
  const owner = yield* inspectVerified(options)
  if (!owner) return yield* Effect.fail(new Error("Confirmed background service is missing"))
  const timing = ensureTiming(options)
  // A non-ready owner cannot supply a handoff; any ticket already on disk could belong to another owner.
  if (owner.state === "ready") {
    const context = yield* Effect.context<FileSystem.FileSystem>()
    const check = inspectVerified(options).pipe(Effect.asVoid)
    const denied = new Error("Confirmed background service no longer owns the registration or could not be verified")
    yield* Effect.tryPromise({
      try: (signal) =>
        PtyHandoff.prepare(options.file, owner.info, timing.requestTimeout, () =>
          Effect.runPromiseWith(context)(check, { signal }).catch(() => {
            throw denied
          }),
        ),
      catch: (cause) => cause,
    }).pipe(
      Effect.catch((cause) =>
        cause === denied
          ? Effect.fail(denied)
          : Effect.logWarning("Failed to prepare persistent terminals for replacement"),
      ),
    )
  }
  yield* inspectVerified(options)
  yield* Effect.try(() => process.kill(owner.info.pid, "SIGTERM"))
  // Once health disappears we cannot authorize another signal. Leave unregistering to the owner.
  yield* stopped(owner.info.pid).pipe(Effect.retry(poll(timing)))
})

// A missing or corrupt file means no valid info; callers treat both
// the same (the registering server self-evicts, clients rediscover).
const read = Effect.fnUntraced(function* (file?: string) {
  const fs = yield* FileSystem.FileSystem
  const text = yield* fs.readFileString(file ?? fallback()).pipe(Effect.option)
  if (Option.isNone(text)) return undefined
  return yield* decode(text.value).pipe(Effect.option, Effect.map(Option.getOrUndefined))
})

const registered = Effect.fnUntraced(function* (file?: string, timeout?: number) {
  const info = yield* read(file)
  if (info === undefined) return { info: undefined, service: undefined, timedOut: false }
  return { info, ...(yield* Effect.promise(() => probeResult(info, timeout))) }
})

// 50ms cadence bounded at ~5s, shared by stop escalation and each ensure
// discovery window.
const poll = (timing: EnsureTiming) =>
  Schedule.max([Schedule.spaced(timing.stopPollInterval), Schedule.recurs(timing.stopPollAttempts)])

const signal = (pid: number, name: NodeJS.Signals) =>
  Effect.try({ try: () => process.kill(pid, name), catch: (cause) => cause }).pipe(Effect.ignore)

const stopped = Effect.fnUntraced(function* (pid: number) {
  const running = yield* Effect.try({ try: () => process.kill(pid, 0), catch: () => false }).pipe(
    Effect.orElseSucceed(() => false),
  )
  if (!running) return true
  return yield* Effect.fail(new Error(`Server process ${pid} is still running`))
})

const terminate = Effect.fnUntraced(function* (info: Info, options: { readonly file?: string }, timing: EnsureTiming) {
  const current = yield* read(options.file)
  if (current === undefined || !same(current, info)) return
  yield* signal(info.pid, "SIGTERM")
  const done = yield* stopped(info.pid).pipe(Effect.retry(poll(timing)), Effect.option)
  // The registration can disappear or change hands before this process exits. Only the PID we
  // signalled can tell us whether it has stopped, so escalate based on that process.
  if (Option.isNone(done)) {
    yield* signal(info.pid, "SIGKILL")
    yield* stopped(info.pid).pipe(Effect.retry(poll(timing)))
  }
  const latest = yield* read(options.file)
  if (latest === undefined || !same(latest, info)) return
  const fs = yield* FileSystem.FileSystem
  yield* fs.remove(options.file ?? fallback()).pipe(Effect.ignore)
})

/** Effect-based local service lifecycle operations. */
export const Service = {
  discover,
  incumbent,
  ensure,
  stop,
  headers,
  Info,
  inspectVerified,
  ensureVerified,
  stopVerified,
}
