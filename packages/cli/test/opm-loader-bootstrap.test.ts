import { expect, test } from "bun:test"
import { invokeHook } from "@opencode/util/opm-named-hooks"
import { link, mkdir, symlink, unlink, writeFile } from "node:fs/promises"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { prepareTerminalStartup, preflightLoader, runLoader } from "../src/services/opm-loader-bootstrap"
import { scanOpmLoaderInventory } from "../src/services/opm-loader-inventory"
import { isolatedEnv } from "./fixture/environment"
import { tmpdir } from "./fixture/tmpdir"

async function selected(root: string) {
  const inventory = await scanOpmLoaderInventory([root])
  if (inventory.kind !== "single") throw new Error("Fixture loader could not be identified")
  return { directory: inventory.selected.path, fingerprint: inventory.groups[0].fingerprint }
}

test("preflight validates identity without evaluating the candidate", async () => {
  await using home = await tmpdir()
  const directory = path.join(home.path, "opm")
  await mkdir(directory)
  await writeFile(path.join(directory, "loader.ts"), 'throw new Error("must not evaluate during preflight")')
  const loader = await selected(home.path)

  await expect(preflightLoader(loader)).resolves.toBeUndefined()
  await writeFile(path.join(directory, "helper.ts"), 'export const text = "changed after selection"')
  await expect(preflightLoader(loader)).rejects.toMatchObject({ code: "changed" })
  await expect(runLoader({ ...loader, target: "terminal" })).rejects.toMatchObject({ code: "changed" })
})

test("loads the optional startup entry separately from bootstrap after verifying its digest", async () => {
  await using home = await tmpdir()
  const directory = path.join(home.path, "opm")
  await mkdir(directory)
  await writeFile(path.join(directory, "loader.ts"), 'throw new Error("bootstrap was evaluated early")')
  const legacy = await selected(home.path)
  await expect(prepareTerminalStartup(legacy)).resolves.toBeUndefined()

  await writeFile(path.join(directory, "startup.ts"), "export function startup() {}")
  await expect(prepareTerminalStartup(legacy)).rejects.toMatchObject({ code: "changed" })
  const optedIn = await selected(home.path)
  const load = (await prepareTerminalStartup(optedIn))!
  const startup = await load()
  expect(startup).toBeFunction()
  expect(await load()).toBe(startup)
})

test("service bootstrap neither loads nor validates the terminal startup export", async () => {
  await using home = await tmpdir()
  const directory = path.join(home.path, "opm")
  await mkdir(directory)
  await writeFile(path.join(directory, "loader.ts"), "export function bootstrap() {}")
  await writeFile(path.join(directory, "startup.ts"), 'throw new Error("not a service entrypoint")')
  const loader = await selected(home.path)
  await expect(runLoader({ ...loader, target: "service" })).resolves.toBeUndefined()
  const load = (await prepareTerminalStartup(loader))!
  await expect(load()).rejects.toMatchObject({
    code: "startup",
    message: "Could not load OPM startup.ts.",
  })
})

test("messaging setup is published only after successful bootstrap and cannot be replaced", async () => {
  await using home = await tmpdir()
  const directory = path.join(home.path, "opm")
  await mkdir(directory)
  const entrypoint = path.join(directory, "loader.ts")
  await writeFile(
    entrypoint,
    `export async function bootstrap(context) {
      context.registerMessaging(() => {})
      await Promise.resolve()
      context.status("bootstrap finished")
    }`,
  )
  const stages: string[] = []
  await runLoader({
    ...(await selected(home.path)),
    target: "service",
    status: (message) => stages.push(message),
    onMessagingSetup: () => stages.push("messaging installed"),
  })
  expect(stages).toEqual(["bootstrap finished", "messaging installed"])

  // Bun caches imports by URL, so load the invalid batch from a separate root.
  const duplicate = path.join(home.path, "duplicate")
  await mkdir(path.join(duplicate, "opm"), { recursive: true })
  await writeFile(
    path.join(duplicate, "opm", "loader.ts"),
    `export function bootstrap(context) {
      context.registerMessaging(() => {})
      try { context.registerMessaging(() => {}) } catch {}
    }`,
  )
  await expect(
    runLoader({
      ...(await selected(duplicate)),
      target: "terminal",
      onMessagingSetup: () => stages.push("unexpected installation"),
    }),
  ).rejects.toMatchObject({ code: "bootstrap" })
  expect(stages).toEqual(["bootstrap finished", "messaging installed"])
})

test("requires a normalized absolute loader root with a regular loader.ts directly inside it", async () => {
  await using home = await tmpdir()
  const directory = path.join(home.path, "opm")
  await mkdir(path.join(directory, "program"), { recursive: true })
  await writeFile(path.join(directory, "program", "loader.ts"), "export function bootstrap() {}")
  const loader = await selected(home.path)
  await expect(preflightLoader({ ...loader, directory: "opm" })).rejects.toMatchObject({ code: "unusable" })
  await expect(preflightLoader({ ...loader, directory: path.join(directory, "program") })).rejects.toMatchObject({
    code: "unusable",
  })
  await expect(preflightLoader(loader)).rejects.toMatchObject({ code: "unusable" })

  await mkdir(path.join(directory, "loader.ts"))
  await expect(preflightLoader(await selected(home.path))).rejects.toMatchObject({ code: "unusable" })
})

// Windows symlink creation can require privileges not available to the test runner.
test.skipIf(process.platform === "win32")(
  "rejects aliased entrypoints but preserves discovery's extension-root aliases",
  async () => {
    await using home = await tmpdir()
    const directory = path.join(home.path, "opm")
    const wrapper = path.join(home.path, "wrapper")
    await mkdir(directory)
    await mkdir(wrapper)
    await writeFile(path.join(directory, "real.ts"), "export function bootstrap() {}")
    await symlink("real.ts", path.join(directory, "loader.ts"))
    await expect(preflightLoader(await selected(home.path))).rejects.toMatchObject({ code: "unusable" })

    const alias = path.join(wrapper, "alias")
    const hardlinked = path.join(wrapper, "opm")
    await symlink(home.path, alias, "dir")
    await mkdir(hardlinked)
    await link(path.join(directory, "real.ts"), path.join(hardlinked, "loader.ts"))
    await expect(preflightLoader(await selected(wrapper))).rejects.toMatchObject({ code: "unusable" })
    await unlink(path.join(directory, "loader.ts"))
    await writeFile(path.join(directory, "loader.ts"), "export function bootstrap() {}")
    await expect(preflightLoader(await selected(alias))).resolves.toBeUndefined()
  },
)

test("awaits bootstrap and disables a retained status reporter when the callback finishes", async () => {
  await using home = await tmpdir()
  const directory = path.join(home.path, "opm")
  await mkdir(directory)
  const file = path.join(directory, "loader.ts")
  await writeFile(
    file,
    `
      const pending = Promise.withResolvers()
      export const finish = pending.resolve
      export let retained
      export async function bootstrap({ target, status }) {
        retained = status
        status(target + ":started")
        await pending.promise
        status(target + ":finished")
      }
    `,
  )
  const started = Promise.withResolvers<void>()
  const statuses: string[] = []
  let finished = false
  const running = runLoader({
    ...(await selected(home.path)),
    target: "terminal",
    status(message) {
      statuses.push(message)
      started.resolve()
    },
  }).then(() => {
    finished = true
  })

  await Promise.race([started.promise, running])
  const module = await import(pathToFileURL(file).href)
  expect(statuses).toEqual(["terminal:started"])
  expect(finished).toBe(false)
  module.finish()
  await running
  module.retained("late")
  expect(statuses).toEqual(["terminal:started", "terminal:finished"])
})

test("passes only a positive duplicate-copy count to terminal bootstrap", async () => {
  await using home = await tmpdir()
  const directory = path.join(home.path, "opm")
  await mkdir(directory)
  await writeFile(
    path.join(directory, "loader.ts"),
    `
      export function bootstrap(context) {
        context.status(JSON.stringify({ ...context, keys: Object.keys(context).sort() }))
      }
    `,
  )

  const loader = await selected(home.path)
  const contexts: unknown[] = []
  const status = (message: string) => contexts.push(JSON.parse(message))
  await runLoader({ ...loader, target: "terminal", duplicateCopies: 2, status })
  await runLoader({ ...loader, target: "terminal", duplicateCopies: 0, status })
  await runLoader({ ...loader, target: "terminal", status })
  await expect(runLoader({ ...loader, target: "service", status })).resolves.toBeUndefined()

  expect(contexts).toEqual([
    {
      target: "terminal",
      duplicateCopies: 2,
      keys: ["duplicateCopies", "registerHook", "registerMessaging", "registerTuiSetup", "status", "target"],
    },
    { target: "terminal", keys: ["registerHook", "registerMessaging", "registerTuiSetup", "status", "target"] },
    { target: "terminal", keys: ["registerHook", "registerMessaging", "registerTuiSetup", "status", "target"] },
    { target: "service", keys: ["registerHook", "registerMessaging", "status", "target"] },
  ])
})

test("returns terminal setup only after bootstrap, without activating it or retaining it for another launch", async () => {
  await using home = await tmpdir()
  const directory = path.join(home.path, "opm")
  await mkdir(directory)
  const file = path.join(directory, "loader.ts")
  await writeFile(
    file,
    `
      export let retained
      export async function bootstrap(context) {
        if (context.target !== "terminal" || retained) return
        retained = context.registerTuiSetup
        await Promise.resolve()
        context.registerTuiSetup(() => { throw new Error("requires the live TUI") })
      }
    `,
  )
  const loader = await selected(home.path)
  expect(await runLoader({ ...loader, target: "terminal" })).toBeFunction()
  const module = await import(pathToFileURL(file).href)
  expect(() => module.retained(() => {})).toThrow("registration is closed")
  await expect(runLoader({ ...loader, target: "terminal" })).resolves.toBeUndefined()
  await expect(runLoader({ ...loader, target: "service" })).resolves.toBeUndefined()
})

test("closes setup registration before queued work from a synchronous bootstrap", async () => {
  await using home = await tmpdir()
  const directory = path.join(home.path, "opm")
  await mkdir(directory)
  const file = path.join(directory, "loader.ts")
  await writeFile(
    file,
    `
      const late = Promise.withResolvers()
      export const attempted = late.promise
      export function bootstrap({ registerTuiSetup }) {
        queueMicrotask(() => {
          try {
            registerTuiSetup(() => {})
            late.resolve("accepted")
          } catch (error) {
            late.resolve(error.message)
          }
        })
        return {}
      }
    `,
  )
  await expect(runLoader({ ...(await selected(home.path)), target: "terminal" })).resolves.toBeUndefined()
  const module = await import(pathToFileURL(file).href)
  await expect(module.attempted).resolves.toContain("registration is closed")
})

test.each(["throw", "invalid named hook", "invalid TUI setup"])(
  "rejects a terminal batch containing both registration types after %s",
  async (failure) => {
    await using home = await tmpdir()
    const directory = path.join(home.path, "opm")
    await mkdir(directory)
    const file = path.join(directory, "loader.ts")
    const fail = {
      throw: 'throw new Error("private detail")',
      "invalid named hook": 'registerHook({ target: "service.session.readTitle", phase: "after", run() {} })',
      "invalid TUI setup": "registerTuiSetup(null)",
    }[failure]
    await writeFile(
      file,
      `
        export let retained
        export async function bootstrap({ registerHook, registerTuiSetup, status }) {
          retained = registerTuiSetup
          registerHook({ target: "terminal.prompt.placeholder", phase: "after", run: () => "staged" })
          registerTuiSetup(() => {})
          status("staged")
          await Promise.resolve()
          ${failure === "throw" ? fail : `try { ${fail} } catch { status("caught") }`}
        }
      `,
    )
    const statuses: string[] = []
    await expect(
      runLoader({
        ...(await selected(home.path)),
        target: "terminal",
        status: (message) => statuses.push(message),
      }),
    ).rejects.toMatchObject({ code: "bootstrap", message: "OPM loader bootstrap failed." })
    expect(statuses).toEqual(failure === "throw" ? ["staged"] : ["staged", "caught"])
    const module = await import(pathToFileURL(file).href)
    expect(() => module.retained(() => {})).toThrow("registration is closed")
    expect(invokeHook("terminal.prompt.placeholder", ["original"], (example) => example)).toBe("original")
  },
)

test.each([
  ['throw new Error("secret detail")', "Could not load OPM loader.ts."],
  ["export default function bootstrap() {}", "OPM loader.ts must export a named bootstrap function."],
  [
    'export async function bootstrap() { await Promise.resolve(); throw new Error("secret detail") }',
    "OPM loader bootstrap failed.",
  ],
])("reports import, named-export, and callback failures without exposing loader errors", async (source, message) => {
  await using home = await tmpdir()
  const directory = path.join(home.path, "opm")
  await mkdir(directory)
  await writeFile(path.join(directory, "loader.ts"), source)
  const loader = await selected(home.path)

  await expect(preflightLoader(loader)).resolves.toBeUndefined()
  const run = runLoader({ ...loader, target: "service" })
  await expect(run).rejects.toMatchObject({ code: "bootstrap", message })
  await expect(run).rejects.not.toHaveProperty("cause")
})

test.each(["throw", "caught invalid registration"])("discards a staged batch after %s", async (failure) => {
  await using home = await tmpdir()
  const directory = path.join(home.path, "opm")
  await mkdir(directory)
  const file = path.join(directory, "loader.ts")
  await writeFile(
    file,
    `
      export let retained
      export async function bootstrap({ registerHook, status }) {
        retained = registerHook
        registerHook({ target: "service.session.readTitle", phase: "after", run: () => "staged" })
        status("staged")
        await Promise.resolve()
        ${
          failure === "throw"
            ? 'throw new Error("private detail")'
            : `try {
                 registerHook({ target: "terminal.prompt.placeholder", phase: "after", run: () => "wrong process" })
               } catch {
                 status("caught")
               }`
        }
      }
    `,
  )
  const statuses: string[] = []
  await expect(
    runLoader({
      ...(await selected(home.path)),
      target: "service",
      status: (message) => statuses.push(message),
    }),
  ).rejects.toMatchObject({ code: "bootstrap", message: "OPM loader bootstrap failed." })

  expect(statuses).toEqual(failure === "throw" ? ["staged"] : ["staged", "caught"])
  const module = await import(pathToFileURL(file).href)
  expect(() => module.retained({ target: "service.session.readTitle", phase: "after", run: () => "late" })).toThrow(
    "registration is closed",
  )
  await expect(invokeHook("service.session.readTitle", ["original"], (title) => title)).resolves.toBe("original")
})

test("commits on-disk TypeScript hooks only after compiled bootstrap succeeds", async () => {
  await using home = await tmpdir()
  const outfile = path.join(home.path, process.platform === "win32" ? "probe.exe" : "probe")
  const build = await Bun.build({
    entrypoints: ["./test/fixture/opm-loader-bootstrap-probe.ts"],
    compile: { outfile, autoloadDotenv: false, autoloadBunfig: false },
  })
  expect(build.success).toBe(true)

  // Neither the selected module nor its helper existed when Bun compiled the caller.
  const root = path.join(home.path, "external # configuration")
  const directory = path.join(root, "opm")
  await mkdir(directory, { recursive: true })
  await writeFile(path.join(directory, "helper.ts"), 'export const message: string = "external helper"')
  await writeFile(
    path.join(directory, "loader.ts"),
    `
      import { message } from "./helper.js"
      export async function bootstrap({ target, status, registerHook }) {
        await Promise.resolve()
        registerHook({ target: "terminal.prompt.placeholder", phase: "after", run: (result) => result + ": " + message })
        status(target + ": " + message)
      }
    `,
  )
  const loader = await selected(root)
  const child = Bun.spawnSync([outfile, loader.directory, loader.fingerprint], {
    cwd: home.path,
    env: isolatedEnv(home.path),
  })
  expect(child.stderr.toString()).toBe("")
  expect(child.exitCode).toBe(0)
  expect(child.stdout.toString().trim()).toBe(
    "terminal: external helper\nstaged: original\ncommitted: original: external helper",
  )
})
