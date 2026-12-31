import type { TuiContribution } from "@opencode/tui"
import { beginHookRegistration, type RegisterHook } from "@opencode/util/opm-named-hooks"
import { lstat } from "node:fs/promises"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { scanOpmLoaderInventory } from "./opm-loader-inventory"
import type { OpmMessagingSetup } from "./opm-messaging-host"
import type { StartupHost } from "./opm-startup"

type LoaderIdentity = {
  readonly directory: string
  readonly fingerprint: string
}

type LoaderTarget =
  | { readonly target: "service"; readonly duplicateCopies?: never }
  | {
      readonly target: "terminal"
      /** Other identical copies of the selection, supplied only after recruiting a new managed service. */
      readonly duplicateCopies?: number
    }

export type OpmLoaderContext = (
  | Extract<LoaderTarget, { target: "service" }>
  | (Extract<LoaderTarget, { target: "terminal" }> & {
      /** Stage synchronous setup for the live TUI after successful bootstrap. */
      readonly registerTuiSetup: (setup: TuiContribution) => void
    })
) & {
  /** Display text; ignored after bootstrap settles, or when the caller has no status sink. */
  readonly status: (message: string) => void
  /** Stage a named hook for this process. Available only during bootstrap. */
  readonly registerHook: RegisterHook
  /** Stage one messaging setup; the host is provided only after successful bootstrap. */
  readonly registerMessaging: (setup: OpmMessagingSetup) => void
}

type LoaderInput = LoaderIdentity &
  LoaderTarget & {
    status?: OpmLoaderContext["status"]
    onMessagingSetup?: (setup: OpmMessagingSetup) => void
  }

/** Optional named export in root startup.ts; only the consenting managed terminal loads it. */
export type OpmLoaderStartup = (host: StartupHost) => void | Promise<void>

export class OpmLoaderError extends Error {
  constructor(
    readonly code: "unusable" | "changed" | "bootstrap" | "startup",
    message: string,
  ) {
    super(message)
    this.name = "OpmLoaderError"
  }
}

/** Checks structure and inventory identity, not syntax, exports, or module resolution. */
export async function preflightLoader(input: LoaderIdentity): Promise<void> {
  await checkedEntrypoint(input)
}

/** Inspect the companion without evaluating it, so the terminal can choose its first frame. */
export async function prepareTerminalStartup(input: LoaderIdentity) {
  await checkedEntrypoint(input)
  const entrypoint = path.join(input.directory, "startup.ts")
  const entry = await lstat(entrypoint).catch((cause: NodeJS.ErrnoException) => {
    if (cause.code === "ENOENT") return undefined
    throw new OpmLoaderError("startup", "Could not check OPM startup.ts.")
  })
  if (!entry) return
  if (!entry.isFile() || entry.nlink !== 1)
    throw new OpmLoaderError("startup", "OPM startup.ts must be a regular, unlinked root file.")
  return async (): Promise<OpmLoaderStartup> => {
    const module: { startup?: unknown } = await import(pathToFileURL(entrypoint).href).catch(() => {
      throw new OpmLoaderError("startup", "Could not load OPM startup.ts.")
    })
    if (typeof module.startup !== "function")
      throw new OpmLoaderError("startup", "OPM startup.ts must export a named startup function.")
    return module.startup as OpmLoaderStartup
  }
}

/** Requires selection and any needed consent for this exact directory. Does not hot-reload modules. */
export function runLoader(input: LoaderInput & { target: "terminal" }): Promise<TuiContribution | undefined>
export function runLoader(input: LoaderInput & { target: "service" }): Promise<undefined>
export async function runLoader(input: LoaderInput): Promise<TuiContribution | undefined> {
  const entrypoint = await checkedEntrypoint(input)
  // A file URL keeps runtime ESM resolution relative to the real on-disk module,
  // including when the caller was bundled into a standalone executable.
  const module: { bootstrap?: unknown } = await import(pathToFileURL(entrypoint).href).catch(() => {
    throw new OpmLoaderError("bootstrap", "Could not load OPM loader.ts.")
  })
  if (typeof module.bootstrap !== "function")
    throw new OpmLoaderError("bootstrap", "OPM loader.ts must export a named bootstrap function.")

  const bootstrap = module.bootstrap as (context: OpmLoaderContext) => unknown
  const duplicateCopies = input.duplicateCopies ?? 0
  let report = input.status
  let open = true
  let invalidTuiSetup = false
  let messaging: OpmMessagingSetup | undefined
  let invalidMessaging = false
  const setups: TuiContribution[] = []
  const hooks = beginHookRegistration(input.target)
  try {
    const common = {
      registerHook: hooks.registerHook,
      registerMessaging(setup: OpmMessagingSetup) {
        if (!open) throw new Error("OPM messaging setup registration is closed.")
        if (invalidMessaging || messaging || typeof setup !== "function") {
          invalidMessaging = true
          throw new TypeError("Expected one OPM messaging setup callback.")
        }
        messaging = setup
      },
      status(message: string) {
        if (typeof message === "string") report?.(message)
      },
    }
    const pending = bootstrap(
      input.target === "terminal"
        ? {
            ...common,
            target: "terminal",
            ...(Number.isSafeInteger(duplicateCopies) && duplicateCopies > 0 ? { duplicateCopies } : {}),
            registerTuiSetup(setup) {
              if (!open) throw new Error("OPM TUI setup registration is closed.")
              if (invalidTuiSetup) throw new Error("OPM TUI setup registration batch was rejected.")
              if (typeof setup !== "function") {
                invalidTuiSetup = true
                throw new TypeError("Expected an OPM TUI setup callback.")
              }
              setups.push(setup)
            },
          }
        : { ...common, target: "service" },
    )
    // Await actual thenables only; a synchronous bootstrap must close before queued callbacks run.
    if (pending && (typeof pending === "object" || typeof pending === "function")) {
      const then = (pending as { then?: unknown }).then
      if (typeof then === "function") await { then: then.bind(pending) }
    }
    if (invalidTuiSetup) throw new Error("OPM TUI setup registration batch was rejected.")
    if (invalidMessaging) throw new Error("OPM messaging setup registration batch was rejected.")
    const committed = setups.slice()
    hooks.commit()
    if (messaging) input.onMessagingSetup?.(messaging)
    if (committed.length) return (host) => committed.forEach((setup) => setup(host))
  } catch {
    throw new OpmLoaderError("bootstrap", "OPM loader bootstrap failed.")
  } finally {
    open = false
    setups.length = 0
    hooks.close()
    report = undefined
  }
}

async function checkedEntrypoint(input: LoaderIdentity) {
  if (!path.isAbsolute(input.directory) || input.directory !== path.resolve(input.directory))
    throw new OpmLoaderError("unusable", "Expected a selected absolute OPM loader directory.")

  const root = path.dirname(input.directory)
  if (input.directory !== path.join(root, "opm"))
    throw new OpmLoaderError("unusable", "Expected a selected absolute OPM loader directory.")

  const inventory = await scanOpmLoaderInventory([root])
  if (inventory.kind !== "single" || inventory.selected.path !== input.directory)
    throw new OpmLoaderError("unusable", "The selected OPM loader directory is missing or unreadable.")

  const entrypoint = path.join(input.directory, "loader.ts")
  const entry = await lstat(entrypoint).catch(() => undefined)
  if (!entry?.isFile() || entry.nlink !== 1)
    throw new OpmLoaderError("unusable", "The selected OPM loader requires a regular, unlinked root loader.ts file.")

  // This is the discovery digest, not an atomic filesystem snapshot or a sandbox.
  if (inventory.groups[0].fingerprint !== input.fingerprint)
    throw new OpmLoaderError("changed", "The selected OPM loader changed after discovery.")

  return entrypoint
}
