export * as ServerProcess from "./server-process"

import { NodeServices } from "@effect/platform-node"
import { LoaderFingerprint, Service } from "@opencode/client/effect/service"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { OPENCODE_ARTIFACT, OPENCODE_CHANNEL, OPENCODE_VERSION, OPM_BUILD } from "./version"
import { AppProcess } from "@opencode/util/process"
import { randomBytes, randomUUID } from "node:crypto"
import path from "node:path"
import { Effect, Option, Redacted, Schema } from "effect"
import { PersistentPty } from "@opencode/schema/persistent-pty"
import { HttpServer } from "effect/http"
import { NetAddress } from "effect/net"
import { Env } from "./env"
import { PortOwner } from "./services/port-owner"
import { ServiceConfig } from "./services/service-config"
import { RetainedImage } from "./services/retained-image"
import { ServiceRegistration } from "./services/service-registration"
import { RemoteTunnel } from "./services/remote-tunnel"
import { WebUi } from "./services/web-ui"
import { OpmBootstrapProgress } from "./services/opm-bootstrap-progress"
import { withOpmBootstrapLock } from "./services/opm-launch-coordination"
import { databasePath } from "./database-path"
import type { OpmMessagingSetup } from "./services/opm-messaging-host"

export type Mode = "default" | "service" | "stdio"

export type Options = {
  readonly mode: Mode
  readonly hostname?: string
  readonly port?: number
  readonly cors?: readonly string[]
}

const LOADER_HANDOFF = "OPENCODE_INTERNAL_OPM_LOADER"
const LoaderSelection = Schema.Struct({
  directory: Schema.String.check(Schema.makeFilter((directory) => path.isAbsolute(directory))),
  fingerprint: LoaderFingerprint,
})
export type LoaderSelection = typeof LoaderSelection.Type
const decodeLoader = Schema.decodeUnknownOption(Schema.fromJsonString(LoaderSelection))

/** Internal spawn environment; the child consumes this before applying its saved environment. */
export function loaderEnvironment(loader?: LoaderSelection) {
  return { [LOADER_HANDOFF]: loader === undefined ? "" : JSON.stringify(loader) }
}

// The process effect lives until server shutdown; tracing it would parent every request to one process-lifetime trace.
export const run = Effect.fnUntraced(function* (options: Options) {
  const inherited = process.env[LOADER_HANDOFF]
  if (OPM_BUILD) delete process.env[LOADER_HANDOFF]
  const loader =
    OPM_BUILD && options.mode === "service" && inherited !== undefined
      ? Option.getOrUndefined(decodeLoader(inherited))
      : undefined
  const status = OPM_BUILD && options.mode === "service" ? OpmBootstrapProgress.take() : undefined
  if (OPM_BUILD && options.mode === "service") {
    if (!loader) return yield* Effect.fail(new Error("Starting an OPM background service requires a selected loader"))
    const file = path.join(Global.Path.state, ServiceConfig.filename())
    if (yield* inspectOpmIncumbent(file, loader).pipe(Effect.provide(NodeServices.layer))) return
  }
  return yield* processEffect(options, loader, status).pipe(
    Effect.provide(
      LayerNode.compile(LayerNode.group([Global.node, AppProcess.node]), {
        replacements: [
          Global.node.replace(
            Global.layerWith(process.env.OPENCODE_CONFIG_DIR ? { config: process.env.OPENCODE_CONFIG_DIR } : {}),
          ),
        ],
      }),
    ),
    Effect.provide(NodeServices.layer),
  )
})

const inspectOpmIncumbent = Effect.fnUntraced(function* (file: string, loader: LoaderSelection) {
  const owner = yield* Service.inspectVerified({ file })
  if (!owner) return false
  if (
    owner.info.mode !== "opm" ||
    owner.info.version !== OPENCODE_VERSION ||
    owner.info.loaderFingerprint !== loader.fingerprint ||
    owner.state === "failed"
  )
    return yield* Effect.fail(new Error("Another service owns the local registration; launch opm interactively"))
  return true
})

const processEffect = Effect.fnUntraced(function* (
  options: Options,
  loader?: LoaderSelection,
  status?: (message: string) => void,
) {
  const inherited = process.env.OPENCODE_PTY_HANDOFF
  delete process.env.OPENCODE_PTY_HANDOFF
  const handoff =
    inherited === undefined
      ? undefined
      : yield* Schema.decodeUnknownEffect(Schema.fromJsonString(PersistentPty.Handoff))(inherited).pipe(
          Effect.catch(() =>
            Effect.logWarning("Ignoring invalid PTY restart handoff; persistent terminals will start fresh").pipe(
              Effect.as(undefined),
            ),
          ),
        )
  const global = yield* Global.Service
  // A sandbox may deny $HOME; the service then keeps the cwd it was launched from.
  if (options.mode === "service")
    yield* Effect.try(() => process.chdir(global.home)).pipe(
      Effect.catch((cause) => Effect.logWarning("failed to change service directory to home", { cause })),
    )
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const foreground = options.mode === "default"
      const serviceOptions = options.mode === "service" ? yield* ServiceConfig.options() : undefined
      const config = options.mode === "service" ? yield* ServiceConfig.read() : {}
      const hostname = options.hostname ?? config.hostname ?? "127.0.0.1"
      const port = options.port ?? config.port ?? (options.mode === "service" ? ServiceConfig.defaultPort() : undefined)
      const findIncumbent =
        serviceOptions !== undefined && port !== undefined
          ? loader
            ? inspectOpmIncumbent(serviceOptions.file, loader)
            : Service.incumbent({ ...serviceOptions, url: serviceURL(hostname, port) }).pipe(
                Effect.map((owner) => owner !== undefined),
              )
          : undefined
      if (!loader && findIncumbent !== undefined && (yield* findIncumbent)) return
      // Desktop can launch the service directly without injecting its saved environment.
      const savedEnvironment = { ...ServiceConfig.processEnv(config.env) }
      if (OPM_BUILD) {
        delete savedEnvironment[LOADER_HANDOFF]
        delete savedEnvironment[OpmBootstrapProgress.envKey]
      }
      Object.assign(process.env, savedEnvironment)
      // Keep a package-manager or curl install replaceable while the service runs; Desktop updates its own copy.
      if (options.mode === "service" && process.platform === "win32" && RetainedImage.installed(global.home))
        yield* RetainedImage.retain(global.cache, "service")
      const { start } = yield* Effect.promise(() => import("@opencode/server/process"))
      const environmentPassword = yield* Env.password
      // Keep the lease credential out of the environment inherited by tools.
      if (options.mode === "stdio") {
        delete process.env.OPENCODE_PASSWORD
        delete process.env.OPENCODE_SERVER_PASSWORD
      }
      const password =
        options.mode === "service"
          ? config.password || randomBytes(32).toString("base64url")
          : environmentPassword
            ? Redacted.value(environmentPassword)
            : randomBytes(32).toString("base64url")
      if (!password) return yield* Effect.fail(new Error("Missing server password"))
      const instanceID = randomUUID()
      const transform = yield* WebUi.handler()
      const backup =
        loader && serviceOptions
          ? (yield* Effect.promise(() => import("./services/opm-loader-backup"))).OpmLoaderBackup.handler({
              instanceID,
              password,
            })
          : undefined
      const remote = { urls: [] as ReadonlyArray<string> }
      const launch = start(
        {
          app: {
            name: process.env.OPENCODE_CLIENT ?? OPENCODE_ARTIFACT,
            version: OPENCODE_VERSION,
            channel: OPENCODE_CHANNEL,
          },
          hostname,
          port,
          cors: options.cors ?? config.cors,
          password,
          pty: { handoff },
          simulation: truthy(process.env.OPENCODE_SIMULATE),
          database: {
            path: databasePath(global.data),
          },
          models: {
            url: process.env.OPENCODE_MODELS_URL,
            file: process.env.OPENCODE_MODELS_PATH,
            fetch: !truthy(process.env.OPENCODE_DISABLE_MODELS_FETCH),
          },
          config: {
            directory: process.env.OPENCODE_CONFIG_DIR,
            project: !truthy(
              process.env.OPENCODE_CONFIG_PROJECT_DISABLE ?? process.env.OPENCODE_DISABLE_PROJECT_CONFIG,
            ),
            // Config reads .claude only for skills; CLAUDE.md is gated under instructions.
            claude: !(
              truthy(process.env.OPENCODE_DISABLE_CLAUDE_CODE) ||
              truthy(process.env.OPENCODE_DISABLE_CLAUDE_CODE_SKILLS)
            ),
            file: process.env.OPENCODE_CONFIG,
            content: process.env.OPENCODE_CONFIG_CONTENT,
          },
          instructions: {
            claude: !(
              truthy(process.env.OPENCODE_DISABLE_CLAUDE_CODE) ||
              truthy(process.env.OPENCODE_DISABLE_CLAUDE_CODE_PROMPT)
            ),
          },
          windows: {
            gitbash: process.env.OPENCODE_GIT_BASH_PATH,
          },
          fs: {
            filewatcher: !truthy(process.env.OPENCODE_FILEWATCHER_DISABLE ?? process.env.OPENCODE_DISABLE_FILEWATCHER),
            fff:
              process.env.OPENCODE_DISABLE_FFF === undefined
                ? process.platform !== "win32"
                : !truthy(process.env.OPENCODE_DISABLE_FFF),
          },
        },
        serviceOptions === undefined
          ? undefined
          : {
              onListen: (address, shutdown) => {
                const register = Effect.gen(function* () {
                  let messaging: OpmMessagingSetup | undefined
                  if (loader) {
                    if (yield* inspectOpmIncumbent(serviceOptions.file, loader))
                      return yield* Effect.fail(new Error("An OPM background service registered during launch"))
                    const { OpmLoaderError, runLoader } = yield* Effect.promise(
                      () => import("./services/opm-loader-bootstrap"),
                    )
                    yield* Effect.tryPromise({
                      try: () =>
                        runLoader({
                          ...loader,
                          target: "service",
                          status,
                          onMessagingSetup: (setup) => (messaging = setup),
                        }),
                      catch: (cause) =>
                        new Error(
                          cause instanceof OpmLoaderError
                            ? `OPM service loader bootstrap failed: ${cause.message}`
                            : "OPM service loader bootstrap failed",
                        ),
                    })
                  }
                  if (!OPM_BUILD && !config.password) yield* ServiceConfig.password(password)
                  const cleanup = yield* ServiceRegistration.register({
                    address,
                    password,
                    id: instanceID,
                    file: serviceOptions.file,
                    loaderFingerprint: loader?.fingerprint,
                    shutdown,
                  })
                  const setup = messaging
                  return yield* Effect.gen(function* () {
                    if (OPM_BUILD && !config.password) yield* ServiceConfig.password(password)
                    if (!setup || process.platform !== "linux") return cleanup
                    const { startServiceMessaging } = yield* Effect.promise(
                      () => import("./services/opm-messaging-host"),
                    )
                    const link = yield* Effect.tryPromise({
                      try: () => startServiceMessaging(setup, { instanceID, password }),
                      catch: () => new Error("OPM service messaging could not start"),
                    })
                    return Effect.sync(() => link.close()).pipe(Effect.ensuring(cleanup))
                  }).pipe(Effect.onError(() => cleanup))
                })
                // Bind first; arbitrate by registration as well, even if contenders bound different ports.
                return loader ? withOpmBootstrapLock(serviceOptions.file, register) : register
              },
            },
        backup ? (app) => backup(transform(app)) : transform,
        () => remote.urls,
      )
      const server = yield* launch.pipe(
        Effect.catch((error) => {
          if (findIncumbent === undefined || !addressInUse(error)) return Effect.fail(error)
          return Effect.gen(function* () {
            const deadline = Date.now() + 15_000
            while (Date.now() < deadline) {
              const found = yield* findIncumbent.pipe(Effect.timeoutOption(deadline - Date.now()))
              if (Option.isSome(found) && found.value) return
              yield* Effect.sleep("100 millis")
              if (Date.now() >= deadline) break
              // Failed binds close their scope; a successful bind may take longer than this window to boot.
              const server = yield* launch.pipe(Effect.catchIf(addressInUse, () => Effect.void))
              if (server !== undefined) return server
            }
            const owner = port === undefined ? undefined : yield* PortOwner.describe(port, hostname)
            return yield* Effect.fail(
              new Error(
                `Managed service port ${port} on ${hostname} is already in use by ${owner ?? "another process"}. ` +
                  "Configure another port with `opencode service set port <port>` and start the service again.",
                { cause: error },
              ),
            )
          })
        }),
      )
      if (server === undefined) return
      if (serviceOptions !== undefined && config.remote !== undefined && NetAddress.isInetAddress(server.address)) {
        const bound = NetAddress.formatIp(server.address.address)
        // A wildcard bind also listens on loopback, which is all the tunnel needs to reach.
        const target =
          bound === "0.0.0.0" || bound === "::"
            ? `127.0.0.1:${server.address.port}`
            : NetAddress.formatInet(server.address)
        yield* Effect.forkScoped(
          RemoteTunnel.run({
            route: config.remote.route,
            target,
            onURL: (url) => {
              remote.urls = url === undefined ? [] : [url]
            },
          }),
        )
      }
      const url = HttpServer.formatAddress(server.address)
      console.log(options.mode === "stdio" ? JSON.stringify({ url }) : `server listening on ${url}`)
      if (foreground && !environmentPassword) console.log(`server password ${password}`)
      return yield* options.mode === "service"
        ? server.shutdown
        : options.mode === "stdio"
          ? waitForStdinClose()
          : Effect.never
    }).pipe(Effect.annotateLogs({ role: "server" })),
  )
})

function serviceURL(hostname: string, port: number) {
  return `http://${hostname.includes(":") ? `[${hostname}]` : hostname}:${port}`
}

function truthy(value?: string) {
  return value === "1" || value?.toLowerCase() === "true"
}

function addressInUse(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false
  if ("code" in error && error.code === "EADDRINUSE") return true
  return "cause" in error && addressInUse(error.cause)
}

function waitForStdinClose() {
  return Effect.callback<void>((resume) => {
    const close = () => resume(Effect.void)
    process.stdin.once("end", close)
    process.stdin.once("close", close)
    process.stdin.resume()
    if (process.stdin.readableEnded || process.stdin.destroyed) close()
    return Effect.sync(() => {
      process.stdin.off("end", close)
      process.stdin.off("close", close)
      process.stdin.pause()
    })
  })
}
