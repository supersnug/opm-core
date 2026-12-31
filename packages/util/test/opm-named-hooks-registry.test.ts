import { expect, expectTypeOf, test } from "bun:test"
import type { beginHookRegistration, hasHooks, HookRegistration, invokeHook } from "@opencode/util/opm-named-hooks"

const terminal = "terminal.prompt.placeholder"
const service = "service.session.readTitle"

function freshRegistry(): Promise<{
  beginHookRegistration: typeof beginHookRegistration
  hasHooks: typeof hasHooks
  invokeHook: typeof invokeHook
}> {
  // Each module instance models an initially empty process; production has no reset API.
  return import(`../src/opm-named-hooks.ts?registry-test-${crypto.randomUUID()}`)
}

test("publishes staged hooks together and invokes phases in registration order", async () => {
  const { beginHookRegistration, hasHooks, invokeHook } = await freshRegistry()
  const batch = beginHookRegistration("terminal")
  const trace: string[] = []
  const original = (text: string) => {
    trace.push(`original:${text}`)
    return `${text}-original`
  }

  batch.registerHook({ target: terminal, phase: "before", run: ([text]) => [`${text}-before`] })
  batch.registerHook({
    target: terminal,
    phase: "before",
    run: ([text]) => {
      trace.push(`before:${text}`)
    },
  })
  batch.registerHook({
    target: terminal,
    phase: "replace",
    run: ([text], callOriginal) => {
      trace.push(`replace:${text}`)
      return `${callOriginal()}-replace`
    },
  })
  batch.registerHook({ target: terminal, phase: "after", run: (result) => `${result}-after1` })
  expect(hasHooks(terminal)).toBe(false)
  expect(invokeHook(terminal, ["example"], original)).toBe("example-original")
  trace.length = 0
  batch.commit()
  batch.close()

  const next = beginHookRegistration("terminal")
  next.registerHook({
    target: terminal,
    phase: "after",
    run: (result, [text]) => `${result}-after2:${text}`,
  })
  next.commit()
  expect(hasHooks(terminal)).toBe(true)
  expect(hasHooks(service)).toBe(false)
  const result = invokeHook(terminal, ["example"], original)
  expectTypeOf(result).toEqualTypeOf<string>()
  expect(result).toBe("example-before-original-replace-after1-after2:example-before")
  expect(trace).toEqual(["before:example-before", "replace:example-before", "original:example-before"])
})

test("a replacement conflict rejects the whole next batch, including when bootstrap catches it", async () => {
  const { beginHookRegistration, invokeHook } = await freshRegistry()
  const first = beginHookRegistration("terminal")
  first.registerHook({ target: terminal, phase: "replace", run: () => "installed" })
  first.commit()

  const conflict = beginHookRegistration("terminal")
  conflict.registerHook({ target: terminal, phase: "after", run: () => "must not install" })
  expect(() => conflict.registerHook({ target: terminal, phase: "replace", run: () => "duplicate" })).toThrow(
    "Duplicate replacement",
  )
  expect(() => conflict.commit()).toThrow("batch was rejected")
  expect(invokeHook(terminal, ["example"], () => "original")).toBe("installed")
})

test("overlapping batches cannot publish conflicting replacements", async () => {
  const { beginHookRegistration, invokeHook } = await freshRegistry()
  const winner = beginHookRegistration("terminal")
  const overlapping = beginHookRegistration("terminal")
  winner.registerHook({ target: terminal, phase: "replace", run: () => "winner" })
  overlapping.registerHook({ target: terminal, phase: "replace", run: () => "loser" })
  overlapping.registerHook({ target: terminal, phase: "after", run: () => "must not install" })
  winner.commit()
  expect(() => overlapping.commit()).toThrow("Duplicate replacement")
  expect(invokeHook(terminal, ["example"], () => "original")).toBe("winner")
})

test.each([
  { target: "private value", phase: "before", run: () => undefined },
  { target: "constructor", phase: "before", run: () => undefined },
  { target: service, phase: "before", run: () => undefined },
  { target: terminal, phase: "private value", run: () => undefined },
  { target: terminal, phase: "after", run: null },
  null,
])("poisons a caught invalid registration (case %#)", async (invalid) => {
  const { beginHookRegistration, hasHooks } = await freshRegistry()
  const batch = beginHookRegistration("terminal")
  batch.registerHook({ target: terminal, phase: "after", run: () => "must not install" })
  expect(() => batch.registerHook(invalid as HookRegistration)).toThrow(/OPM named hook/)
  expect(() => batch.commit()).toThrow("batch was rejected")
  expect(hasHooks(terminal)).toBe(false)
  expect(hasHooks(service)).toBe(false)
})

test("rejects two replacements for the same target in one batch", async () => {
  const { beginHookRegistration, hasHooks } = await freshRegistry()
  const batch = beginHookRegistration("service")
  const replacement = { target: service, phase: "replace", run: () => "replacement" } as const
  batch.registerHook(replacement)
  expect(() => batch.registerHook(replacement)).toThrow("Duplicate replacement")
  expect(() => batch.commit()).toThrow("batch was rejected")
  expect(hasHooks(service)).toBe(false)
})

test("discard and commit both close retained registration callbacks", async () => {
  const { beginHookRegistration, hasHooks, invokeHook } = await freshRegistry()
  const failed = beginHookRegistration("terminal")
  failed.registerHook({ target: terminal, phase: "replace", run: () => "discarded" })
  failed.close()
  expect(() => failed.registerHook({ target: terminal, phase: "before", run: () => ["late"] })).toThrow("closed")
  expect(() => failed.commit()).toThrow("closed")
  expect(hasHooks(terminal)).toBe(false)

  const success = beginHookRegistration("terminal")
  const retained = success.registerHook
  retained({ target: terminal, phase: "after", run: (result) => `${result}-installed` })
  success.commit()
  expect(() => success.commit()).toThrow("closed")
  expect(() => retained({ target: terminal, phase: "before", run: () => ["late"] })).toThrow("closed")
  expect(invokeHook(terminal, ["example"], (text) => text)).toBe("example-installed")
})

test("awaits mixed async and sync callbacks in order and snapshots the committed batch for each invocation", async () => {
  const { beginHookRegistration, invokeHook } = await freshRegistry()
  const batch = beginHookRegistration("service")
  const entered = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const trace: string[] = []
  batch.registerHook({
    target: service,
    phase: "before",
    async run([title]) {
      entered.resolve()
      await resume.promise
      trace.push(`before1:${title}`)
      return [`${title}-before1`]
    },
  })
  batch.registerHook({
    target: service,
    phase: "before",
    run: ([title]) => {
      trace.push(`before2:${title}`)
      return [`${title}-before2`]
    },
  })
  batch.registerHook({
    target: service,
    phase: "replace",
    async run([title], callOriginal) {
      trace.push(`replace:${title}`)
      const pending = callOriginal()
      expectTypeOf(pending).toEqualTypeOf<Promise<string>>()
      return `${await pending}-replace`
    },
  })
  batch.registerHook({
    target: service,
    phase: "after",
    async run(result) {
      await Promise.resolve()
      trace.push(`after:${result}`)
    },
  })
  batch.commit()
  const pending = invokeHook(service, ["title"], (title) => {
    trace.push(`original:${title}`)
    return `${title}-original`
  })
  expectTypeOf(pending).toEqualTypeOf<Promise<string>>()
  await entered.promise
  const next = beginHookRegistration("service")
  next.registerHook({ target: service, phase: "after", run: (result) => `${result}-new` })
  next.commit()
  resume.resolve()

  expect(await pending).toBe("title-before1-before2-original-replace")
  expect(trace).toEqual([
    "before1:title",
    "before2:title-before1",
    "replace:title-before1-before2",
    "original:title-before1-before2",
    "after:title-before1-before2-original-replace",
  ])
  expect(await invokeHook(service, ["next"], async (title) => title)).toBe("next-before1-before2-replace-new")
})

test("sync replacement can skip the original, but repeated or late calls cannot run it again", async () => {
  const { beginHookRegistration, invokeHook } = await freshRegistry()
  const batch = beginHookRegistration("terminal")
  let retained: (() => string) | undefined
  let originalCalls = 0
  let afterCalls = 0
  batch.registerHook({
    target: terminal,
    phase: "replace",
    run([mode], callOriginal) {
      retained = callOriginal
      if (mode === "skip") return "skipped"
      expectTypeOf(callOriginal).toEqualTypeOf<() => string>()
      callOriginal()
      return callOriginal()
    },
  })
  batch.registerHook({
    target: terminal,
    phase: "after",
    run: () => {
      afterCalls++
    },
  })
  batch.commit()
  const original = () => {
    originalCalls++
    return "original"
  }
  expect(invokeHook(terminal, ["skip"], original)).toBe("skipped")
  expect(() => retained?.()).toThrow("at most once")
  expect(originalCalls).toBe(0)
  expect(() => invokeHook(terminal, ["repeat"], original)).toThrow("at most once")
  expect(originalCalls).toBe(1)
  expect(afterCalls).toBe(1)
})

test("propagates async original rejection through a replacement without retrying or running after", async () => {
  const { beginHookRegistration, invokeHook } = await freshRegistry()
  const batch = beginHookRegistration("service")
  const failure = new Error("original failed")
  let originalCalls = 0
  let afterCalls = 0
  batch.registerHook({ target: service, phase: "replace", run: (_args, callOriginal) => callOriginal() })
  batch.registerHook({
    target: service,
    phase: "after",
    run: () => {
      afterCalls++
    },
  })
  batch.commit()

  await expect(
    invokeHook(service, ["title"], async () => {
      originalCalls++
      throw failure
    }),
  ).rejects.toBe(failure)
  expect(originalCalls).toBe(1)
  expect(afterCalls).toBe(0)
})

test.each(["before", "replace", "after"] as const)(
  "rejects a rejected Promise returned by a sync %s without an unhandled rejection",
  async (phase) => {
    const { beginHookRegistration, invokeHook } = await freshRegistry()
    const batch = beginHookRegistration("terminal")
    batch.registerHook({
      target: terminal,
      phase,
      run: async () => {
        throw new Error("unexpected async hook rejection")
      },
    } as unknown as HookRegistration)
    batch.commit()
    expect(() => invokeHook(terminal, ["example"], (text) => text)).toThrow(
      `Synchronous OPM named hook ${terminal} (${phase}) returned a thenable`,
    )
    // Let Bun's unhandled-rejection check run before this case ends.
    await new Promise<void>((resolve) => setImmediate(resolve))
  },
)

test("consumes a custom sync thenable using the original receiver and only one then lookup", async () => {
  const { beginHookRegistration, invokeHook } = await freshRegistry()
  const batch = beginHookRegistration("terminal")
  let lookups = 0
  let rejected = false
  const thenable = {
    get then() {
      lookups++
      return function (this: unknown, _resolve: unknown, reject: (error: Error) => void) {
        rejected = this === thenable
        reject(new Error("custom thenable rejected"))
      }
    },
  }
  batch.registerHook({ target: terminal, phase: "replace", run: () => thenable } as unknown as HookRegistration)
  batch.commit()
  expect(() => invokeHook(terminal, ["example"], (text) => text)).toThrow("returned a thenable")
  await new Promise<void>((resolve) => setImmediate(resolve))
  expect(lookups).toBe(1)
  expect(rejected).toBe(true)
})
