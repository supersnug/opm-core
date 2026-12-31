import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { run, type TuiInput } from "@opencode/tui"
import { Commands } from "../commands"
import { Runtime } from "../../framework/runtime"
import { Config } from "../../config"
import { Context, Effect, Exit, FileSystem, Option, Queue, Schedule, Scope, Semaphore } from "effect"
import { CliError } from "effect/cli"
import { ServerConnection } from "../../services/server-connection"
import { Updater } from "../../services/updater"
import { UpdatePreflight } from "../../services/update-preflight"
import { Npm } from "@opencode/util/npm"
import { OPENCODE_ARTIFACT, OPENCODE_CHANNEL, OPENCODE_HIGHLIGHTS, OPENCODE_VERSION, OPM_BUILD } from "../../version"
import { Env } from "../../env"
import { Service, type VerifiedOwner } from "@opencode/client/effect/service"
import { OpenCode } from "@opencode/client/promise"
import { findSession } from "../../session-target"
import { errorMessage } from "../../util/error"
import { ServiceConfig } from "../../services/service-config"
import { OpmManagedService } from "../../services/opm-managed-service"
import type { Candidate } from "../../services/opm-loader-selection"
import type { Result as OpmBackupResult } from "../../services/opm-loader-backup"
import type { OpmMessagingSetup } from "../../services/opm-messaging-host"
import { OpmTerminalRestart } from "../../services/opm-terminal-restart"

export default Runtime.handler(Commands, (input) =>
  Effect.gen(function* () {
    const restored = OPM_BUILD ? yield* Effect.try({ try: OpmTerminalRestart.take, catch: restartError }) : undefined
    let draftRestored = false
    if (restored?.state.draft)
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (!draftRestored) process.stderr.write("The restarted OPM terminal did not restore its unsent draft.\n")
        }),
      )
    const requestedDirectory = Option.getOrUndefined(input.directory)
    const requestedServer = Option.getOrUndefined(input.server)
    if (requestedDirectory !== undefined) {
      const isDirectory = yield* FileSystem.FileSystem.pipe(
        Effect.flatMap((fileSystem) => fileSystem.stat(requestedDirectory)),
        Effect.map((info) => info.type === "Directory"),
        Effect.orElseSucceed(() => false),
      )
      // `opencode login` reads as a mistyped command more often than a directory, so answer with help, not ENOENT.
      if (!isDirectory)
        return yield* new CliError.ShowHelp({
          commandPath: [Commands.name],
          errors: [new CliError.ValidationError({ message: `No directory or command named "${requestedDirectory}"` })],
        })
      process.chdir(requestedDirectory)
    }
    const preflight = OPM_BUILD ? undefined : UpdatePreflight.make()
    if (preflight) yield* Effect.addFinalizer(() => Effect.promise(() => preflight.close()))
    const serviceStarts = yield* Queue.unbounded<{
      readonly reason: "missing" | "version-mismatch"
      readonly previousVersion?: string
    }>()
    yield* Queue.take(serviceStarts).pipe(
      Effect.flatMap((event) => Effect.logInfo("background service starting", event)),
      Effect.forever,
      Effect.forkScoped,
    )
    const implicitOpm =
      OPM_BUILD && requestedServer === undefined && !input.standalone && !(yield* ServiceConfig.read()).disabled
    if (restored && !implicitOpm)
      return yield* Effect.fail(new Error("The restarted terminal requires managed OPM service configuration."))
    const managed = implicitOpm
      ? yield* startOpm(input, () => Queue.offerUnsafe(serviceStarts, { reason: "missing" }), restored?.owner)
      : undefined
    if (implicitOpm && !managed) return
    const server =
      managed?.server ??
      (yield* ServerConnection.resolve({
        server: requestedServer,
        standalone: input.standalone,
        mismatch: "replace",
        onStart: (reason, previousVersion) => {
          Queue.offerUnsafe(serviceStarts, { reason, previousVersion })
          if (reason === "version-mismatch" && preflight?.begin(previousVersion)) return
          process.stderr.write(
            reason === "version-mismatch"
              ? "Restarting background server (version mismatch)...\n"
              : "Starting background server...\n",
          )
        },
      }).pipe(
        Effect.tapError(() =>
          preflight
            ? Effect.promise(() => preflight.fail("OpenCode update could not start the new background service"))
            : Effect.void,
        ),
      ))
    const route = restored?.state.route
    const session =
      route?.type === "session" ? route.sessionID : route ? undefined : Option.getOrUndefined(input.session)
    // A missing --session ID becomes the ID of the session the first prompt creates.
    const sessionExists =
      session !== undefined &&
      (yield* Effect.tryPromise({
        try: (signal) =>
          findSession(
            OpenCode.make({ baseUrl: server.endpoint.url, headers: Service.headers(server.endpoint) }),
            session,
            restored ? AbortSignal.any([signal, AbortSignal.timeout(5_000)]) : signal,
          ),
        catch: (cause) => new Error(errorMessage(cause)),
      })) !== undefined
    if (route?.type === "session" && !sessionExists)
      return yield* Effect.fail(new Error("The restarted OPM terminal could not find the previous session."))
    if (restored && managed) yield* managed.server.service.reconnect()
    const updater = yield* Updater.Service
    let installing: string | undefined
    let latest: Updater.RunResult | undefined
    const installListeners = new Set<(version: string) => void>()
    const resultListeners = new Set<(result: Updater.RunResult) => void>()
    // Background checks, `/update` lookups, and manual installs take turns so two installs never overlap.
    const checking = yield* Semaphore.make(1)
    if (!OPM_BUILD)
      yield* updater
        .run((version) => {
          installing = version
          installListeners.forEach((notify) => notify(version))
        })
        .pipe(
          Effect.ensuring(Effect.sync(() => (installing = undefined))),
          Effect.tap((result) =>
            Effect.sync(() => {
              if (!result || (result.type === latest?.type && result.version === latest.version)) return
              latest = result
              resultListeners.forEach((notify) => notify(result))
            }),
          ),
          checking.withPermits(1),
          Effect.repeat(Schedule.spaced("10 minutes")),
          Effect.forkScoped({ startImmediately: true }),
        )
    preflight?.loading()
    const config = yield* Config.Service
    const npm = yield* Npm.Service
    const fileSystem = yield* FileSystem.FileSystem
    const runServicePromise = Effect.runPromiseWith(Context.make(FileSystem.FileSystem, fileSystem))
    const context = yield* Effect.context<FileSystem.FileSystem>()
    const runFork = Effect.runForkWith(context)
    const runPromise = Effect.runPromiseWith(context)
    const service = server.service
    yield* run({
      app: {
        name: process.env.OPENCODE_CLIENT ?? OPENCODE_ARTIFACT,
        version: OPENCODE_VERSION,
        channel: process.env.OPENCODE_TUI_CHANNEL ?? OPENCODE_CHANNEL,
        highlights: OPENCODE_HIGHLIGHTS,
      },
      server: {
        endpoint: server.endpoint,
        // Managed and standalone servers run here; an explicit --server may be on another machine.
        local: requestedServer === undefined,
        service: service
          ? {
              reconnect: (signal) => runServicePromise(service.reconnect(), { signal }),
              restart: () => runServicePromise(service.restart()),
              streamOwner:
                "streamOwner" in service
                  ? async (signal) => {
                      const owner = await runServicePromise(service.streamOwner(), { signal })
                      return {
                        endpoint: owner.endpoint,
                        verify: async (signal) => {
                          await runServicePromise(owner.verify(), { signal })
                        },
                      }
                    }
                  : undefined,
            }
          : undefined,
      },
      args: {
        continue: input.continue,
        sessionID: sessionExists ? session : undefined,
        newSessionID: sessionExists ? undefined : session,
        prompt: Option.getOrUndefined(input.prompt),
        auto: input.auto || input.yolo || input.dangerouslySkipPermissions,
      },
      config: {
        path: config.path,
        get: () => runPromise(config.get()),
        update: (update) => runPromise(config.update(update)),
      },
      updater: OPM_BUILD
        ? undefined
        : {
            remote: requestedServer !== undefined,
            subscribe: (notify) => {
              if (latest) notify(latest)
              resultListeners.add(notify)
              return () => resultListeners.delete(notify)
            },
            check: (signal, notify) => {
              if (installing) notify(installing)
              installListeners.add(notify)
              return runPromise(checking.withPermits(1)(updater.check()), { signal }).finally(() =>
                installListeners.delete(notify),
              )
            },
            apply: (version) => runPromise(checking.withPermits(1)(updater.apply(version))),
          },
      packages: {
        prepare: (spec, install = true) => runPromise(install ? npm.add(spec) : npm.resolve(spec)),
      },
      environment: requestedServer === undefined ? Env.session() : undefined,
      contribute: managed?.contribute,
      managedLifecycle: managed?.lifecycle,
      stageTerminalRestart: managed
        ? (state) =>
            OpmTerminalRestart.stage(state, OpmTerminalRestart.ownerToken(managed.server.restartOwner()), {
              auto: input.auto || input.yolo || input.dangerouslySkipPermissions,
              showCoreIntro: input.showCoreIntro,
              skipLoaderScreen: input.skipLoaderScreen,
            })
        : undefined,
      restoreTerminal: restored
        ? {
            state: restored.state,
            onDraftRestored: () => {
              draftRestored = true
            },
          }
        : undefined,
      onActiveSession: managed?.onActiveSession,
      terminalHandoff: managed?.terminalHandoff ?? (preflight ? () => preflight.finish() : undefined),
      log: (level, message, tags) => {
        const effect =
          level === "debug"
            ? Effect.logDebug(message, tags)
            : level === "warn"
              ? Effect.logWarning(message, tags)
              : level === "error"
                ? Effect.logError(message, tags)
                : Effect.logInfo(message, tags)
        runFork(effect)
      },
    }).pipe(Effect.provide(LayerNode.compile(Global.node)))
  }),
)

const startOpm = Effect.fn("cli.opm.start")(function* (
  input: Runtime.Input<typeof Commands>,
  onStart: () => void,
  restartOwner?: string,
) {
  const { OpmStartup } = yield* Effect.promise(() => import("../../services/opm-startup"))
  const { OpmLoaderSelection } = yield* Effect.promise(() => import("../../services/opm-loader-selection"))
  const { OpmLoaderRecovery } = yield* Effect.promise(() => import("../../services/opm-loader-recovery"))
  const { OpmLoaderBackup } = yield* Effect.promise(() => import("../../services/opm-loader-backup"))
  const { OpmLoaderError, prepareTerminalStartup, preflightLoader, runLoader } = yield* Effect.promise(
    () => import("../../services/opm-loader-bootstrap"),
  )
  const open = (intro = true) =>
    Effect.acquireRelease(
      Effect.tryPromise(() => OpmStartup.open({ intro })),
      (ui) => Effect.tryPromise(() => ui.close()).pipe(Effect.ignore),
    )

  const options = yield* ServiceConfig.options({ checkVersion: true })
  const initial = yield* Effect.scoped(
    Effect.gen(function* () {
      const result = yield* OpmManagedService.inspect(options)
      if (result.type !== "conflict") return result
      const owner = result.owner
      if (owner.info.mode || owner.info.version !== OPENCODE_VERSION)
        return yield* Effect.fail(
          new Error(`Unsupported ${owner.info.mode ?? "stock"} service version ${owner.info.version}; left running`),
        )
      const activeSessions = yield* OpmManagedService.activeSessions(options, owner)
      const ui = yield* open()
      const choice = yield* Effect.tryPromise(() =>
        ui.choose({ pid: owner.info.pid, version: owner.info.version, activeSessions }),
      )
      return { ...result, choice }
    }),
  )
  if (initial.type === "conflict" && initial.choice !== "switch") {
    if (initial.choice === "stock") yield* launchStock(options.file, initial.owner, input)
    return
  }

  const showUnusable = (loader: Candidate, detail: string) =>
    Effect.tryPromise(() =>
      OpmLoaderRecovery.choose({
        kind: "incomplete",
        searched: [loader.directory],
        problems: [{ path: loader.directory, reason: detail }],
        groups: [],
      }),
    )
  const preflight = (loader: Candidate) =>
    Effect.tryPromise({
      try: () => preflightLoader(loader),
      catch: (cause) =>
        cause instanceof OpmLoaderError ? cause.message : "Cannot revalidate the selected OPM loader.",
    }).pipe(Effect.result)
  const scan = yield* Effect.tryPromise(() => OpmLoaderSelection.discover(process.cwd()))
  const attempt = Effect.fnUntraced(function* (found: typeof initial, raced: boolean) {
    const matched =
      found.type === "opm" && !raced ? OpmLoaderSelection.match(scan, found.owner.info.loaderFingerprint) : undefined
    let retiring = found.type === "conflict" ? found.owner : undefined
    let selected: Candidate
    if (found.type === "opm" && !matched) {
      const expected = found.owner
      const activeSessions = yield* OpmManagedService.activeSessions(options, expected).pipe(
        Effect.orElseSucceed(() => undefined),
      )
      const runBackup = Effect.runPromiseWith(yield* Effect.context<FileSystem.FileSystem>())
      let backup: OpmBackupResult | undefined
      const recovery = yield* Effect.tryPromise((signal) =>
        OpmLoaderRecovery.mismatch({
          owner: {
            pid: expected.info.pid,
            version: expected.info.version,
            loaderFingerprint: expected.info.loaderFingerprint,
            activeSessions,
          },
          scan,
          backup: async () =>
            (backup = await runBackup(OpmLoaderBackup.request({ file: options.file, expected }), { signal })),
          raced,
          preflight: async (loader) => {
            const checked = await Effect.runPromise(preflight(loader))
            return checked._tag === "Failure" ? checked.failure : undefined
          },
        }),
      )
      if (backup !== "acknowledged-not-saved" || recovery.action === "quit") return
      if (recovery.action === "stop") {
        yield* OpmManagedService.stopConfirmed(options, expected)
        return
      }
      retiring = expected
      selected = recovery.loader
    } else {
      const loader = matched ?? (yield* Effect.tryPromise(() => OpmLoaderRecovery.choose(scan)))
      if (!loader || !(yield* Effect.tryPromise(() => OpmLoaderRecovery.consent(loader)))) return
      selected = loader
    }
    const prepared = yield* Effect.tryPromise({
      try: async () => {
        if (input.skipLoaderScreen) return preflightLoader(selected).then(() => undefined)
        return prepareTerminalStartup(selected)
      },
      catch: (cause) => cause,
    }).pipe(Effect.result)
    if (prepared._tag === "Failure") {
      const failure = prepared.failure
      yield* showUnusable(
        selected,
        failure instanceof OpmLoaderError ? failure.message : "OPM startup screen could not open.",
      )
      return
    }
    const loadStartup = prepared.success
    const ui = yield* open(!loadStartup || input.showCoreIntro === true)
    const warm = found.type === "opm" && matched ? found.owner : undefined
    const recoverScreen = (detail: string) =>
      Effect.tryPromise(() => ui.close()).pipe(Effect.ignore, Effect.andThen(showUnusable(selected, detail)))
    const waiting = found.type === "conflict" ? "switching" : "waiting"
    const acquisition = yield* Effect.tryPromise({
      try: async () => {
        ui.progress(waiting)
        if (!loadStartup) return
        const screen = await ui.takeover(async (host) => {
          await preflightLoader(selected)
          if (host.signal.aborted) return
          const startup = await loadStartup()
          if (host.signal.aborted) return
          await startup(host)
        })
        // Mount can await its initial paint. Don't recruit or replace an owner using a stale selection.
        await preflightLoader(selected)
        return screen
      },
      catch: (cause) => cause,
    }).pipe(Effect.result)
    if (acquisition._tag === "Failure") {
      const failure = acquisition.failure
      yield* recoverScreen(failure instanceof OpmLoaderError ? failure.message : "OPM startup screen could not open.")
      return
    }
    const screen = acquisition.success
    let recruited = false
    const startupOptions = {
      ...options,
      onStart: () => {
        recruited = true
        onStart()
        if (!screen) return ui.progress("launching")
        // Graphics failure must not escape the recruitment callback and change service arbitration.
        try {
          ui.progress("launching")
        } catch {
          // The startup handle retains the failure for loading/handoff (or closure on service error).
        }
      },
      onProgress: (message: string) => (screen ? screen.progress({ type: "service", message }) : ui.status(message)),
    }
    const server = yield* (
      retiring
        ? ServerConnection.replaceOpm(startupOptions, selected, retiring)
        : ServerConnection.resolveOpm(startupOptions, selected, warm)
    ).pipe(Effect.result)
    const afterStop = "The previous background service stopped and was not restored."
    if (server._tag === "Failure") {
      yield* Effect.tryPromise(() => ui.close()).pipe(Effect.ignore)
      const error = server.failure
      if (error instanceof ServerConnection.OpmLaunchConflict && error.kind === "opm")
        return { type: "conflict", owner: error.owner } as const
      const stopped = error instanceof ServerConnection.OpmReplacementFailure
      const cause = stopped ? error.cause : error
      if (cause.message.includes("OPM service loader bootstrap failed")) {
        yield* Effect.tryPromise(() =>
          OpmLoaderRecovery.bootstrapFailure({
            target: "service",
            directory: selected.directory,
            detail: stopped ? afterStop : undefined,
          }),
        )
        return
      }
      if (warm || (retiring && !stopped) || error instanceof ServerConnection.OpmLaunchConflict)
        return yield* Effect.fail(error)
      return yield* Effect.fail(
        new Error(`The selected OPM background service did not become ready.${stopped ? ` ${afterStop}` : ""}`),
      )
    }

    const copies =
      recruited && scan.kind === "found"
        ? scan.groups.find((group) => group.fingerprint === selected.fingerprint)?.copies.length
        : undefined
    const screenLost = retiring
      ? `The OPM startup screen failed. ${afterStop} The replacement service started.`
      : "The OPM startup screen failed. The background service was left running."
    const loading = yield* Effect.try(() => ui.progress("loading")).pipe(Effect.result)
    if (loading._tag === "Failure") {
      yield* recoverScreen(screenLost)
      return
    }
    let messaging: OpmMessagingSetup | undefined
    const terminal = yield* Effect.tryPromise({
      try: () =>
        runLoader({
          ...selected,
          target: "terminal",
          onMessagingSetup: (setup) => (messaging = setup),
          status: (message) => (screen ? screen.progress({ type: "terminal", message }) : ui.status(message)),
          duplicateCopies: copies && copies > 1 ? copies - 1 : undefined,
        }),
      catch: (cause) => cause,
    }).pipe(Effect.result)
    if (terminal._tag === "Failure") {
      yield* Effect.tryPromise(() => ui.close()).pipe(Effect.ignore)
      const failure = terminal.failure
      if (failure instanceof OpmLoaderError && failure.code !== "bootstrap") {
        yield* showUnusable(selected, failure.message)
        return
      }
      yield* Effect.tryPromise(() =>
        OpmLoaderRecovery.bootstrapFailure({
          target: "terminal",
          directory: selected.directory,
          detail: retiring ? `${afterStop} The replacement service started.` : undefined,
        }),
      )
      return
    }
    // A service can change while the terminal bootstrap is awaiting. Do not attach to a different owner.
    yield* server.success.service.reconnect()
    const setup = messaging
    const scope = yield* Scope.Scope
    const controller = new AbortController()
    yield* Effect.addFinalizer(() => Effect.sync(() => controller.abort()))
    let selectedSession: string | undefined
    let messagingLink: { scope: Scope.Closeable; select(id: string | undefined): void } | undefined
    const closeMessaging = Effect.fnUntraced(function* () {
      const link = messagingLink
      messagingLink = undefined
      if (link) yield* Scope.close(link.scope, Exit.void)
    })
    const connectMessaging = Effect.fnUntraced(function* () {
      if (!setup || process.platform !== "linux") return
      const linkScope = yield* Scope.fork(scope)
      yield* Effect.gen(function* () {
        const { attachTerminalMessaging } = yield* Effect.promise(() => import("../../services/opm-messaging-host"))
        const peer = yield* server.success.connectMessaging()
        yield* Effect.try({
          try: () => {
            messagingLink = { scope: linkScope, select: attachTerminalMessaging(setup, peer, selectedSession) }
          },
          catch: () => new Error("OPM terminal messaging setup failed"),
        })
      }).pipe(
        Scope.provide(linkScope),
        Effect.onExit((exit) => (Exit.isFailure(exit) ? Scope.close(linkScope, exit) : Effect.void)),
      )
    })
    const messagingResult = yield* Effect.result(connectMessaging())
    if (messagingResult._tag === "Failure") {
      yield* recoverScreen("OPM terminal messaging could not connect to the verified background service.")
      return
    }
    const runLifecycle = Effect.runPromiseWith(yield* Effect.context<FileSystem.FileSystem>())
    const restartService = () =>
      runLifecycle(
        Effect.gen(function* () {
          yield* server.success.service.restart()
          yield* closeMessaging()
          yield* connectMessaging().pipe(
            Effect.mapError(() => new Error("The verified service restarted, but OPM messaging did not reconnect.")),
          )
        }),
        { signal: controller.signal },
      )
    const stopService = () =>
      runLifecycle(server.success.service.stop().pipe(Effect.andThen(closeMessaging())), { signal: controller.signal })
    const handoff = yield* Effect.try(() => ui.handoff()).pipe(Effect.result)
    if (handoff._tag === "Failure") {
      yield* recoverScreen(screenLost)
      return
    }
    const terminalHandoff: TuiInput["terminalHandoff"] = async () => handoff.success
    return {
      type: "ready",
      terminalHandoff,
      server: server.success,
      contribute: terminal.success,
      lifecycle: { restartService, stopService },
      onActiveSession: (id: string | undefined) => {
        selectedSession = id
        messagingLink?.select(id)
      },
    } as const
  })
  // A warm restart may reuse the previous owner, not a same-fingerprint owner elected while we were down.
  const changedOwner =
    restartOwner !== undefined &&
    initial.type === "opm" &&
    OpmTerminalRestart.ownerToken(initial.owner) !== restartOwner
  const launched = yield* attempt(initial, changedOwner)
  if (launched?.type !== "conflict") return launched
  const recovered = yield* attempt({ type: "opm", owner: launched.owner }, true)
  if (recovered?.type !== "conflict") return recovered
  return yield* Effect.fail(new Error("The local service changed during OPM recovery"))
})

function restartError(error: unknown) {
  return error instanceof Error ? error : new Error("Could not read the private OPM terminal restart state.")
}

const launchStock = Effect.fn("cli.opm.launch-stock")(function* (
  file: string,
  expected: VerifiedOwner,
  input: Runtime.Input<typeof Commands>,
) {
  const { open, stat } = yield* Effect.promise(() => import("node:fs/promises"))
  const path = Bun.which("opencode")
  if (!path) return yield* Effect.fail(new Error("Stock opencode was not found on PATH"))
  const binary = yield* Effect.acquireRelease(
    Effect.tryPromise(() => open(path, "r")),
    (handle) => Effect.promise(() => handle.close()),
  )
  const [candidate, daemon, self] = yield* Effect.tryPromise(() =>
    Promise.all([
      binary.stat({ bigint: true }),
      stat(`/proc/${expected.info.pid}/exe`, { bigint: true }),
      stat("/proc/self/exe", { bigint: true }),
    ]),
  )
  if (
    candidate.dev !== daemon.dev ||
    candidate.ino !== daemon.ino ||
    (candidate.dev === self.dev && candidate.ino === self.ino)
  )
    return yield* Effect.fail(new Error("The stock opencode on PATH is not the running stock service executable"))
  yield* Service.inspectVerified({ file, expected })
  const session = Option.getOrUndefined(input.session)
  const prompt = Option.getOrUndefined(input.prompt)
  // Pin the checked inode. Explicit --server avoids stock discovery, replacement and managed restart controls.
  const status = yield* Effect.tryPromise(
    () =>
      Bun.spawn(
        [
          `/proc/${process.pid}/fd/${binary.fd}`,
          "--server",
          expected.endpoint.url,
          ...(input.continue ? ["--continue"] : []),
          ...(session !== undefined ? ["--session", session] : []),
          ...(prompt !== undefined ? ["--prompt", prompt] : []),
          ...(input.auto || input.yolo || input.dangerouslySkipPermissions ? ["--auto"] : []),
        ],
        {
          cwd: process.cwd(),
          stdin: "inherit",
          stdout: "inherit",
          stderr: "inherit",
          env: { ...process.env, OPENCODE_PASSWORD: expected.info.password, OPENCODE_DISABLE_AUTOUPDATE: "1" },
        },
      ).exited,
  )
  process.exitCode = status
})
