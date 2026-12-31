const targets = {
  "terminal.prompt.placeholder": { process: "terminal", mode: "sync" },
  "service.session.readTitle": { process: "service", mode: "async" },
} as const

type Signatures = {
  "terminal.prompt.placeholder": { args: readonly [example: string]; result: string }
  "service.session.readTitle": { args: readonly [title: string]; result: string }
}

export type HookTarget = keyof typeof targets
export type HookProcess = (typeof targets)[HookTarget]["process"]
export type HookPhase = "before" | "replace" | "after"
export type HookArgs<T extends HookTarget> = Signatures[T]["args"]
export type HookResult<T extends HookTarget> = Signatures[T]["result"]

type Mode = (typeof targets)[HookTarget]["mode"]
type TargetIn<M extends Mode> = { [T in HookTarget]: (typeof targets)[T]["mode"] extends M ? T : never }[HookTarget]
type Awaitable<R> = R | PromiseLike<R>
type HookReturn<T extends HookTarget, R> = T extends TargetIn<"async"> ? Awaitable<R> : R
type InvocationResult<T extends HookTarget> = T extends TargetIn<"async"> ? Promise<HookResult<T>> : HookResult<T>
type Original<T extends HookTarget> = (...args: HookArgs<T>) => HookReturn<T, HookResult<T>>

export type HookRegistration<T extends HookTarget = HookTarget> = {
  [K in T]: { target: K } & (
    | { phase: "before"; run: (args: HookArgs<K>) => HookReturn<K, HookArgs<K> | void> }
    | {
        phase: "replace"
        run: (args: HookArgs<K>, callOriginal: () => InvocationResult<K>) => HookReturn<K, HookResult<K>>
      }
    | { phase: "after"; run: (result: HookResult<K>, args: HookArgs<K>) => HookReturn<K, HookResult<K> | void> }
  )
}[T]

export type RegisterHook = (entry: HookRegistration) => void

const installed = new Map<HookTarget, readonly HookRegistration[]>()

/** Core owns this transaction; only registerHook is passed to the bootstrapping loader. */
export function beginHookRegistration(process: HookProcess) {
  const staged: HookRegistration[] = []
  let active = true
  let poisoned = false
  const close = () => {
    active = false
    staged.length = 0
  }
  const requireActive = () => {
    if (!active) throw new Error("OPM named hook registration is closed.")
    if (poisoned) throw new Error("OPM named hook registration batch was rejected.")
  }
  const registerHook: RegisterHook = (entry) => {
    requireActive()
    try {
      const hook = decodeRegistration(process, entry)
      // Loader-supplied field accessors may execute during decoding.
      requireActive()
      checkReplacement(hook, staged)
      checkReplacement(hook, installed.get(hook.target) ?? [])
      staged.push(hook)
    } catch (error) {
      poisoned = true
      throw error
    }
  }
  return {
    registerHook,
    commit() {
      try {
        requireActive()
        const pending = new Map<HookTarget, HookRegistration[]>()
        for (const hook of staged) {
          const entries = pending.get(hook.target) ?? [...(installed.get(hook.target) ?? [])]
          // Another bootstrap may have committed while this bootstrap was awaiting.
          checkReplacement(hook, entries)
          entries.push(hook)
          pending.set(hook.target, entries)
        }
        for (const [target, entries] of pending) installed.set(target, entries)
      } finally {
        close()
      }
    },
    close,
  }
}

function decodeRegistration(process: HookProcess, entry: unknown): HookRegistration {
  if (!entry || typeof entry !== "object") throw new TypeError("Invalid OPM named hook registration.")
  let target: unknown
  let phase: unknown
  let run: unknown
  try {
    const fields = entry as Record<string, unknown>
    target = fields.target
    phase = fields.phase
    run = fields.run
  } catch {
    throw new TypeError("Invalid OPM named hook registration.")
  }
  if (typeof target !== "string" || !Object.hasOwn(targets, target)) {
    throw new TypeError("Unknown OPM named hook target.")
  }
  const name = target as HookTarget
  if (targets[name].process !== process) throw new TypeError(`Wrong process for OPM named hook ${name}.`)
  if (phase !== "before" && phase !== "replace" && phase !== "after") {
    throw new TypeError(`Invalid phase for OPM named hook ${name}.`)
  }
  if (typeof run !== "function") throw new TypeError(`Expected a callback for OPM named hook ${name} (${phase}).`)
  return { target: name, phase, run } as HookRegistration
}

function checkReplacement(hook: HookRegistration, existing: readonly HookRegistration[]) {
  if (hook.phase === "replace" && existing.some((entry) => entry.target === hook.target && entry.phase === "replace")) {
    throw new Error(`Duplicate replacement for OPM named hook ${hook.target}.`)
  }
}

export function hasHooks(target: HookTarget): boolean {
  return installed.has(target)
}

export function invokeHook<T extends TargetIn<"sync">>(
  target: T,
  args: HookArgs<T>,
  original: Original<T>,
): HookResult<T>
export function invokeHook<T extends TargetIn<"async">>(
  target: T,
  args: HookArgs<T>,
  original: Original<T>,
): Promise<HookResult<T>>
export function invokeHook(target: HookTarget, args: HookArgs<HookTarget>, original: Original<HookTarget>) {
  if (isSync(target)) return invokeSync(target, args, original as Original<typeof target>)
  return invokeAsync(target, args, original)
}

function isSync(target: HookTarget): target is TargetIn<"sync"> {
  return targets[target].mode === "sync"
}

function hooksFor<T extends HookTarget>(target: T) {
  return (installed.get(target) ?? []) as readonly HookRegistration<T>[]
}

function invokeSync(target: TargetIn<"sync">, args: HookArgs<typeof target>, original: Original<typeof target>) {
  const hooks = hooksFor(target)
  if (!hooks.length) return original(...args)
  const finalArgs = hooks.reduce<HookArgs<typeof target>>(
    (current, hook) => {
      if (hook.phase !== "before") return current
      const run = hook.run
      const next = requireSync(target, hook.phase, run(current))
      return next === undefined ? current : requireTuple(target, next)
    },
    Object.freeze([args[0]]),
  )
  const replacement = hooks.find((hook) => hook.phase === "replace")
  const result = replacement
    ? withSyncReplacement(target, replacement.run, finalArgs, original)
    : original(...finalArgs)
  return hooks.reduce((current, hook) => {
    if (hook.phase !== "after") return current
    const run = hook.run
    const next = requireSync(target, hook.phase, run(current, finalArgs))
    return next === undefined ? current : requireResult(target, hook.phase, next)
  }, result)
}

function withSyncReplacement(
  target: TargetIn<"sync">,
  run: Extract<HookRegistration<typeof target>, { phase: "replace" }>["run"],
  args: HookArgs<typeof target>,
  original: Original<typeof target>,
) {
  const once = bindOriginal(() => original(...args))
  try {
    return requireResult(target, "replace", requireSync(target, "replace", run(args, once.call)))
  } finally {
    once.close()
  }
}

async function invokeAsync(
  target: TargetIn<"async">,
  args: HookArgs<typeof target>,
  original: Original<typeof target>,
) {
  const hooks = hooksFor(target)
  if (!hooks.length) return original(...args)
  let finalArgs: HookArgs<typeof target> = Object.freeze([args[0]])
  for (const hook of hooks) {
    if (hook.phase !== "before") continue
    const run = hook.run
    const next = await run(finalArgs)
    if (next !== undefined) finalArgs = requireTuple(target, next)
  }
  const replacement = hooks.find((hook) => hook.phase === "replace")
  let result = replacement
    ? await withAsyncReplacement(target, replacement.run, finalArgs, original)
    : await original(...finalArgs)
  for (const hook of hooks) {
    if (hook.phase !== "after") continue
    const run = hook.run
    const next = await run(result, finalArgs)
    if (next !== undefined) result = requireResult(target, hook.phase, next)
  }
  return result
}

async function withAsyncReplacement(
  target: TargetIn<"async">,
  run: Extract<HookRegistration<typeof target>, { phase: "replace" }>["run"],
  args: HookArgs<typeof target>,
  original: Original<typeof target>,
) {
  const once = bindOriginal(async () => original(...args))
  try {
    return requireResult(target, "replace", await run(args, once.call))
  } finally {
    once.close()
  }
}

function bindOriginal<R>(original: () => R) {
  let used = false
  return {
    call() {
      if (used) throw new Error("callOriginal is available at most once during OPM named hook replacement.")
      used = true
      return original()
    },
    close() {
      used = true
    },
  }
}

function requireSync<R>(target: HookTarget, phase: HookPhase, value: R): R {
  if (value && (typeof value === "object" || typeof value === "function")) {
    const then = (value as { then?: unknown }).then
    if (typeof then === "function") {
      const apply = then as (this: R, resolve: (value: unknown) => void, reject: (error: unknown) => void) => void
      // Assimilate the captured method (with its receiver) without awaiting the sync hook.
      void Promise.resolve({
        then(resolve: (value: unknown) => void, reject: (error: unknown) => void) {
          apply.call(value, resolve, reject)
        },
      }).catch(() => {})
      throw new TypeError(`Synchronous OPM named hook ${target} (${phase}) returned a thenable.`)
    }
  }
  return value
}

function requireTuple(target: HookTarget, value: unknown): readonly [string] {
  if (!Array.isArray(value) || value.length !== 1 || typeof value[0] !== "string") {
    throw new TypeError(`Invalid argument tuple from OPM named hook ${target} (before).`)
  }
  return Object.freeze([value[0]])
}

function requireResult(target: HookTarget, phase: HookPhase, value: unknown): string {
  if (typeof value !== "string") throw new TypeError(`Invalid result from OPM named hook ${target} (${phase}).`)
  return value
}
