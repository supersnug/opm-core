import { NodeFileSystem } from "@effect/platform-node"
import { Config } from "@opencode/schema/config"
import { Project } from "@opencode/schema/project"
import { AbsolutePath } from "@opencode/schema/schema"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { Hash } from "@opencode/util/hash"
import { Effect, Layer, Option, Schema } from "effect"
import { parse, type ParseError } from "jsonc-parser"
import os from "node:os"
import path from "node:path"
import { ConfigDiscovery } from "../../../core/src/config/discovery"
import { ConfigNormalize } from "../../../core/src/config/normalize"
import { ConfigVariable } from "../../../core/src/config/variable"
import { FlagResolve } from "../../../core/src/flag/resolve"
import { Location } from "../../../core/src/location"
import { OPENCODE_CHANNEL } from "../version"

export interface LoaderRootOptions {
  /** Launch environment; defaults to the local process environment, never a running server's. */
  readonly env?: NodeJS.ProcessEnv
  /** Base for relative launch paths, independent of the Location. */
  readonly cwd?: string
  readonly channel?: string
  readonly system?: string | false
  readonly global?: boolean
  /** Already-resolved local Project ID (one path component), if available independently of discovery. */
  readonly projectID?: string
}

type Overlay =
  | { readonly status: "excluded" }
  | { readonly status: "included"; readonly path: string }
  | {
      readonly status: "unresolved"
      readonly reason: "external-config" | "managed-preferences" | "project-identity"
      readonly path?: string
    }

export interface LoaderRoots {
  readonly directories: readonly string[]
  readonly sources: readonly LoaderRoot[]
  readonly overlay: Overlay
}

export type LoaderRoot = {
  readonly directory: string
  readonly source: "user" | "project" | "overlay" | "system"
}

const excluded = { status: "excluded" } as const
const decodeInfo = Schema.decodeUnknownOption(Config.Info, { errors: "all", onExcessProperty: "ignore" })
const filesystem = FSUtil.layer.pipe(Layer.provide(NodeFileSystem.layer))

/** Discovers existing OpenCode extension roots without starting a service or evaluating plugins. */
export function discoverLoaderRoots(startDirectory: string, options: LoaderRootOptions = {}): Promise<LoaderRoots> {
  const env = options.env ?? process.env
  const cwd = options.cwd ?? process.cwd()
  const home = options.env ? env.HOME || env.USERPROFILE || os.homedir() : os.homedir()
  const config = path.resolve(
    cwd,
    env.OPENCODE_CONFIG_DIR ||
      (options.env ? path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), "opencode") : Global.Path.config),
  )
  const directory = AbsolutePath.make(path.resolve(cwd, startDirectory))
  const location = Location.Service.of({
    directory,
    project: { directory, canonical: directory, id: Project.ID.global },
  })
  const disabled = env.OPENCODE_CONFIG_PROJECT_DISABLE ?? env.OPENCODE_DISABLE_PROJECT_CONFIG
  const discovery = {
    project: disabled !== "1" && disabled?.toLowerCase() !== "true",
    system:
      typeof options.system === "string"
        ? path.resolve(cwd, options.system)
        : (options.system ??
          (process.platform === "win32" ? ConfigDiscovery.systemDirectory(process.platform, env) : undefined)),
    global: options.global,
    file: env.OPENCODE_CONFIG ? path.resolve(cwd, env.OPENCODE_CONFIG) : undefined,
  }

  return Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FSUtil.Service
      // The runtime ignores failed presence probes; inventory must not treat an unreadable root as missing.
      const type = (target: string) =>
        fs.stat(target).pipe(
          Effect.map((stat) => stat.type),
          Effect.catchIf(
            (error) => error.reason._tag === "NotFound",
            () => Effect.undefined,
          ),
          Effect.orDie,
        )
      const checkedFS = FSUtil.Service.of({
        ...fs,
        isDir: (target) => Effect.map(type(target), (kind) => kind === "Directory"),
        isFile: (target) => Effect.map(type(target), (kind) => kind === "File"),
      })
      if (!(yield* checkedFS.isDir(directory))) throw new Error(`Not a directory: ${directory}`)
      const sources = yield* ConfigDiscovery.discover(discovery).pipe(Effect.provideService(FSUtil.Service, checkedFS))
      const user = sources.global && (yield* checkedFS.isDir(sources.global)) ? sources.global : undefined
      const project = sources.project.filter((root) => root.present).map((root) => root.path)
      const system = sources.system?.present ? sources.system.path : undefined
      const overlay =
        user && discovery.project
          ? yield* discoverOverlay({
              sources,
              directory,
              user,
              env,
              channel: options.channel ?? OPENCODE_CHANNEL,
              projectID: options.projectID,
            }).pipe(Effect.provideService(FSUtil.Service, checkedFS))
          : excluded
      const roots: LoaderRoot[] = [
        ...(user ? [{ directory: user, source: "user" as const }] : []),
        ...project.map((directory) => ({ directory, source: "project" as const })),
        ...(overlay.status === "included" ? [{ directory: overlay.path, source: "overlay" as const }] : []),
        ...(system ? [{ directory: system, source: "system" as const }] : []),
      ]
      // Keep physical source aliases from the project walk; collapse only repeated path spellings.
      const byDirectory = new Map(roots.toReversed().map((root) => [root.directory, root]))
      for (const root of roots) byDirectory.set(root.directory, root)
      const effective = [...byDirectory.values()].reverse()
      return { directories: effective.map((root) => root.directory), sources: effective, overlay }
    }).pipe(
      Effect.provideService(Location.Service, location),
      Effect.provideService(Global.Service, Global.make({ home: env.OPENCODE_TEST_HOME ?? home, config })),
      Effect.provide(filesystem),
    ),
  )
}

function discoverOverlay(input: {
  readonly sources: ConfigDiscovery.Sources
  readonly directory: AbsolutePath
  readonly user: AbsolutePath
  readonly env: NodeJS.ProcessEnv
  readonly channel: string
  readonly projectID?: string
}) {
  return Effect.gen(function* (): Effect.fn.Return<Overlay, FSUtil.Error, FSUtil.Service | Global.Service> {
    const fs = yield* FSUtil.Service
    const resolve = (entries: readonly Config.Entry[]) =>
      FlagResolve.resolve({ entries, channel: input.channel, overrides: input.env.OPENCODE_FLAGS }).project_overlay
    const override = resolve([])
    if (override.source === "env" && !override.enabled) return excluded
    if (input.projectID === Project.ID.global || !(yield* fs.isDir(path.join(input.user, "project")))) return excluded
    if (
      input.projectID !== undefined &&
      (input.projectID === "." || input.projectID === ".." || !/^[^/\\\u0000-\u001f\u007f]+$/u.test(input.projectID))
    )
      throw new Error("Expected one local Project ID path component")

    // Project.resolve has a pure directory identity for markerless locations. Repositories may depend
    // on git config, common-dir/cached IDs, or history; do not run VCS or start the Project service.
    const directory = AbsolutePath.make(yield* fs.resolve(input.directory))
    const native = input.projectID ? [] : yield* fs.up({ targets: [".git", ".hg"], start: directory, mode: "first" })
    const projectID = input.projectID ?? (native.length ? undefined : Hash.fast(`directory:${directory}`))
    const overlay = projectID
      ? yield* ConfigDiscovery.overlay().pipe(
          Effect.provideService(
            Location.Service,
            Location.Service.of({
              directory: input.directory,
              project: { directory, canonical: directory, id: Project.ID.make(projectID) },
            }),
          ),
        )
      : undefined
    if (overlay && !overlay.present) return excluded
    if (override.source !== "env") {
      if (input.sources.preferences) return { status: "unresolved", reason: "managed-preferences", path: overlay?.path }
      const local = yield* localDocuments(input)
      // Remote settings rank below all local documents. Test the extremes, which bound
      // every possible remote `experimental` and `all_flags` contribution.
      const withExternal = (enabled: boolean) =>
        resolve([
          new Config.Document({
            type: "document",
            info: new Config.Info({ experimental: { project_overlay: enabled, all_flags: enabled } }),
          }),
          ...local,
        ]).enabled
      if (withExternal(false) !== withExternal(true))
        return { status: "unresolved", reason: "external-config", path: overlay?.path }
      if (!resolve(local).enabled) return excluded
    }
    return overlay ? { status: "included", path: overlay.path } : { status: "unresolved", reason: "project-identity" }
  })
}

function localDocuments(input: {
  readonly sources: ConfigDiscovery.Sources
  readonly directory: AbsolutePath
  readonly user: AbsolutePath
  readonly env: NodeJS.ProcessEnv
}) {
  return Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const load = Effect.fnUntraced(function* (text: string, file?: string) {
      // Provide empty values for unset references so an explicit launch env does not inherit ambient values.
      const env = Object.fromEntries(
        Array.from(text.matchAll(/\{env:([^}]+)\}/g), (match) => [match[1], input.env[match[1]] ?? ""]),
      )
      const substituted = yield* ConfigVariable.substitute({
        ...(file
          ? { type: "path" as const, path: file }
          : { type: "virtual" as const, source: "OPENCODE_CONFIG_CONTENT", dir: input.directory }),
        text,
        env,
      })
      const errors: ParseError[] = []
      const parsed: unknown = parse(substituted, errors, { allowTrailingComma: true })
      if (errors.length) return
      const normalized = ConfigNormalize.normalize(parsed)
      if (normalized.type === "rejected") return
      const info = Option.getOrUndefined(decodeInfo(normalized.encoded))
      return info ? new Config.Document({ type: "document", info }) : undefined
    })
    const files = (root: string) => ConfigDiscovery.names.map((name) => path.join(root, name))
    const loadFile = (file: string) =>
      fs
        .readFileStringSafe(file)
        .pipe(Effect.flatMap((text) => (text === undefined ? Effect.undefined : load(text, file))))
    const below = yield* Effect.forEach(
      [
        ...files(input.user),
        ...(input.sources.explicit ? [input.sources.explicit] : []),
        ...input.sources.direct,
        ...input.sources.project.flatMap((root) => (root.present ? files(root.path) : [])),
      ],
      loadFile,
    )
    const content = input.env.OPENCODE_CONFIG_CONTENT
    const inline = content !== undefined ? yield* load(content) : undefined
    const system = input.sources.system?.present
      ? yield* Effect.forEach(files(input.sources.system.path), loadFile)
      : []
    return [...below, inline, ...system].filter((document) => document !== undefined)
  })
}
