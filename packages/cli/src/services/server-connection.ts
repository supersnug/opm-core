import { Service, type Endpoint, type EnsureOptions, type VerifiedOwner } from "@opencode/client/effect/service"
import { ClientError, isUnauthorizedError, OpenCode } from "@opencode/client/promise"
import { OPENCODE_VERSION, OPM_BUILD } from "../version"
import { Effect, FileSystem, Option, Redacted, Schedule, Scope } from "effect"
import { Global } from "@opencode/util/global"
import { Server as ServerFlag, Standalone as StandaloneFlag } from "../commands/commands"
import { Env } from "../env"
import { ServiceConfig } from "./service-config"
import { OpmManagedService } from "./opm-managed-service"
import { withOpmLaunchLock } from "./opm-launch-coordination"
import { Standalone } from "./standalone"
import { errorMessage } from "../util/error"

export type Args = {
  readonly server?: string
  readonly standalone?: boolean
  readonly mismatch?: "replace" | "ignore" | "error"
  /** Start the background service when none is running. When false, use a standalone server instead. */
  readonly autostart?: boolean
  readonly onStart?: EnsureOptions["onStart"]
}

export type Resolved = {
  readonly endpoint: Endpoint
  readonly service?: ReturnType<typeof managedService> | ReturnType<typeof opmConnection>["service"]
  /** A private server started for this command alone. */
  readonly standalone?: boolean
}

export const resolve = Effect.fn("cli.server-connection.resolve")(function* (
  args: Args = {},
): Effect.fn.Return<Resolved, Error, FileSystem.FileSystem | Global.Service | Scope.Scope> {
  const serverFlag = yield* Effect.serviceOption(ServerFlag).pipe(Effect.map(Option.flatten))
  const standaloneFlag = yield* Effect.serviceOption(StandaloneFlag)
  const server = args.server ?? Option.getOrUndefined(serverFlag)
  const standalone = args.standalone ?? Option.getOrElse(standaloneFlag, () => false)
  if (server !== undefined && standalone)
    return yield* Effect.fail(new Error("--server and --standalone cannot be combined"))
  if (server !== undefined) {
    const password = yield* Env.password
    const endpoint = {
      url: server,
      auth: password ? { type: "basic" as const, username: "opencode", password: Redacted.value(password) } : undefined,
    } satisfies Endpoint
    const client = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) })
    const health = yield* Effect.tryPromise({
      try: () => client.server.info({ signal: AbortSignal.timeout(5_000) }),
      catch: (cause) => connectError(endpoint, cause),
    })
    if (health.version !== OPENCODE_VERSION)
      process.stderr.write(
        `Warning: Server at ${endpoint.url} has version ${health.version}; this client is ${OPENCODE_VERSION}. Continuing anyway.\n`,
      )
    return { endpoint } satisfies Resolved
  }
  if (standalone || (yield* ServiceConfig.read()).disabled === true) {
    return { endpoint: yield* Standalone.start(), standalone: true } satisfies Resolved
  }

  const mismatch = args.mismatch ?? "ignore"
  const options = yield* ServiceConfig.options({ checkVersion: mismatch !== "ignore" })
  if (OPM_BUILD) {
    if (args.autostart === false) {
      const found = yield* OpmManagedService.inspect(options)
      if (found.type !== "opm" || found.owner.state !== "ready" || found.owner.info.loaderFingerprint === undefined)
        return { endpoint: yield* Standalone.start(), standalone: true } satisfies Resolved
      return opmConnection(options, found.owner)
    }
    const owner = yield* OpmManagedService.ensure({ ...options, onStart: args.onStart })
    return opmConnection(options, owner)
  }
  if (args.autostart === false) {
    const endpoint = yield* Service.discover({ ...options, version: undefined })
    if (!endpoint) return { endpoint: yield* Standalone.start(), standalone: true } satisfies Resolved
    return { endpoint, service: managedService(options) } satisfies Resolved
  }
  return {
    endpoint: yield* resolveManaged({ ...options, onStart: args.onStart }, mismatch),
    service: managedService(options),
  } satisfies Resolved
})

/** A verified owner appeared after the caller began a cold launch. The caller owns any recovery UI. */
export class OpmLaunchConflict extends Error {
  #owner: VerifiedOwner

  constructor(
    readonly kind: "opm" | "conflict",
    owner: VerifiedOwner,
  ) {
    super(
      kind === "opm"
        ? "The registered OPM background service has a different loader identity"
        : "Another service owns the local registration",
    )
    this.#owner = owner
  }

  get owner() {
    return this.#owner
  }
}

/** Selected implicit TUI path. A previously inspected incumbent is pinned before waiting on it. */
export const resolveOpm = Effect.fn("cli.server-connection.resolve-opm")(function* (
  options: OpmManagedService.Options,
  loader: OpmManagedService.LoaderSelection,
  expected?: VerifiedOwner,
) {
  if (expected) return opmConnection(options, yield* waitForOpmOwner(options, loader, expected), loader)
  const owner = yield* withOpmLaunchLock(
    options.file,
    Effect.gen(function* () {
      const found = yield* OpmManagedService.inspect(options)
      if (found.type !== "missing") return yield* acceptOpmOwner(options, loader, found)
      return yield* OpmManagedService.ensure(options, loader).pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            // A detached child or stock can register independently of the parent launch lock.
            const found = yield* OpmManagedService.inspect(options)
            if (found.type === "missing") return yield* Effect.fail(error)
            return yield* acceptOpmOwner(options, loader, found)
          }),
        ),
      )
    }),
  )
  return opmConnection(options, owner, loader)
})

function acceptOpmOwner(
  options: OpmManagedService.Options,
  loader: OpmManagedService.LoaderSelection,
  found: { type: "opm" | "conflict"; owner: VerifiedOwner },
) {
  if (found.type === "opm" && found.owner.info.loaderFingerprint === loader.fingerprint)
    return waitForOpmOwner(options, loader, found.owner)
  return Effect.fail(new OpmLaunchConflict(found.type, found.owner))
}

const waitForOpmOwner = Effect.fnUntraced(function* (
  options: OpmManagedService.Options,
  loader: OpmManagedService.LoaderSelection,
  expected: VerifiedOwner,
) {
  if (
    expected.info.mode !== "opm" ||
    expected.info.version !== OPENCODE_VERSION ||
    expected.info.loaderFingerprint !== loader.fingerprint
  )
    return yield* Effect.fail(new Error("The selected loader does not match the verified OPM service"))
  const owner = yield* Service.inspectVerified({ file: options.file, expected }).pipe(
    Effect.repeat({
      until: (owner) => owner?.state !== "waiting",
      schedule: Schedule.spaced("25 millis").pipe(Schedule.upTo({ duration: "120 seconds" })),
    }),
  )
  if (owner?.state !== "ready") return yield* Effect.fail(new Error("The verified OPM background service is not ready"))
  return owner
})

/** The caller already confirmed this exact owner; selection and dialogue stay outside arbitration. */
export const replaceOpm = Effect.fn("cli.server-connection.replace-opm")(function* (
  options: OpmManagedService.Options,
  loader: OpmManagedService.LoaderSelection,
  expected: VerifiedOwner,
) {
  return opmConnection(options, yield* replaceOpmOwner(options, loader, expected), loader)
})

function replaceOpmOwner(
  options: OpmManagedService.Options,
  loader: OpmManagedService.LoaderSelection,
  expected: VerifiedOwner,
) {
  return withOpmLaunchLock(
    options.file,
    Effect.gen(function* () {
      const { preflightLoader, OpmLoaderError } = yield* Effect.promise(() => import("./opm-loader-bootstrap"))
      yield* Effect.tryPromise({
        try: () => preflightLoader(loader),
        catch: (cause) =>
          new Error(
            cause instanceof OpmLoaderError
              ? `${cause.message} The background service was left running.`
              : "Cannot revalidate the selected OPM loader. The background service was left running.",
          ),
      })
      yield* OpmManagedService.stopConfirmed(options, expected)
      return yield* OpmManagedService.ensure(options, loader, { requireRecruitment: true }).pipe(
        Effect.mapError((cause) => new OpmReplacementFailure(cause)),
      )
    }),
  )
}

export class OpmReplacementFailure extends Error {
  constructor(override readonly cause: Error) {
    super("The previous OPM service stopped, but its replacement did not become ready. No rollback was attempted.", {
      cause,
    })
  }
}

function opmConnection(
  options: OpmManagedService.Options,
  initial: VerifiedOwner,
  loader?: OpmManagedService.LoaderSelection,
) {
  let owner = initial
  let stopped = false
  // In-session restart must not notify the terminal startup renderer, which has already closed.
  const replacementOptions = { file: options.file, command: options.command, env: options.env }
  const retired = () => new Error("The managed OPM service was stopped by this terminal")
  const verifyOwner = (expected: VerifiedOwner) =>
    stopped ? Effect.fail(retired()) : OpmManagedService.reconnect(replacementOptions, expected)
  return {
    endpoint: initial.endpoint,
    // Internal CLI-only snapshot for revalidation after a terminal image replacement.
    restartOwner: () => owner,
    connectMessaging: Effect.fn("cli.opm.connect-messaging")(function* () {
      const expected = owner
      const verify = () => verifyOwner(expected)
      yield* verify()
      const { connectOpmMessaging } = yield* Effect.promise(() => import("./opm-messaging-transport"))
      const peer = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: (signal) =>
            connectOpmMessaging({ instanceID: expected.info.id, password: expected.info.password, signal }),
          catch: () => new Error("OPM terminal messaging could not connect"),
        }),
        (peer) => Effect.sync(() => peer.close()),
      )
      yield* verify()
      return peer
    }),
    service: {
      reconnect: () => verifyOwner(owner),
      streamOwner: Effect.fn("cli.opm.stream-owner")(function* () {
        const expected = owner
        const verify = () => verifyOwner(expected)
        return { endpoint: yield* verify(), verify }
      }),
      restart: Effect.fn("cli.opm.restart")(function* () {
        if (!loader) return yield* Effect.fail(new Error("Restarting the OPM service requires a selected loader"))
        if (stopped) return yield* Effect.fail(retired())
        const expected = owner
        yield* Service.inspectVerified({ file: options.file, expected })
        owner = yield* replaceOpmOwner(replacementOptions, loader, expected)
      }),
      stop: Effect.fn("cli.opm.stop")(function* () {
        if (!loader) return yield* Effect.fail(new Error("Stopping the OPM service requires a selected loader"))
        const expected = owner
        yield* withOpmLaunchLock(
          options.file,
          Effect.gen(function* () {
            if (stopped) return yield* Effect.fail(retired())
            yield* OpmManagedService.stopConfirmed(replacementOptions, expected)
            stopped = true
          }),
        )
      }),
    },
  }
}

function managedService(options: EnsureOptions) {
  const reconnectOptions = { ...options, version: undefined }
  return {
    reconnect: () => Service.ensure(reconnectOptions),
    restart: () =>
      Effect.gen(function* () {
        yield* Service.stop({ file: options.file, pty: "handoff" })
        yield* Service.ensure(reconnectOptions)
      }),
  }
}

export const shutdownPersistentPty = Effect.fn("cli.server-connection.shutdown-persistent-pty")(function* (
  options: EnsureOptions,
) {
  const endpoint = yield* Service.discover({ ...options, version: undefined })
  if (!endpoint) return
  const client = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) })
  yield* Effect.tryPromise(() => client.experimental.persistentPty.shutdown())
})

const resolveManaged = Effect.fnUntraced(function* (options: EnsureOptions, mismatch: NonNullable<Args["mismatch"]>) {
  if (mismatch === "replace") return yield* Service.ensure(options)
  if (mismatch === "ignore") return yield* Service.ensure({ ...options, version: undefined })

  const compatible = yield* Service.discover(options)
  if (compatible !== undefined) return compatible
  const existing = yield* Service.discover({ ...options, version: undefined })
  if (existing !== undefined)
    return yield* Effect.fail(new Error("Background server version does not match this client"))
  return yield* Service.ensure(options)
})

function connectError(endpoint: Endpoint, cause: unknown) {
  if (isUnauthorizedError(cause)) {
    return new Error(
      endpoint.auth === undefined
        ? `Server at ${endpoint.url} requires a password; set OPENCODE_PASSWORD`
        : `Server at ${endpoint.url} rejected the password`,
      { cause },
    )
  }
  if (cause instanceof ClientError && cause.reason === "Transport")
    return new Error(`Could not reach server at ${endpoint.url}: ${errorMessage(cause.cause ?? cause)}`, { cause })
  return new Error(
    `Server at ${endpoint.url} did not provide a compatible V2 health response: ${errorMessage(cause)}`,
    { cause },
  )
}

export * as ServerConnection from "./server-connection"
