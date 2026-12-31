import { NodeFileSystem } from "@effect/platform-node"
import { expect, test } from "bun:test"
import { Effect, FileSystem } from "effect"
import { readdir, rename, unlink } from "node:fs/promises"
import { Service } from "../src/effect/service"
import { withEnsureTiming } from "../src/service-timing"
import { serviceFixture } from "./fixture/service-fixture"

function run<A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem>) {
  return Effect.runPromise(effect.pipe(Effect.provide(NodeFileSystem.layer)))
}

const loaderFingerprint = "a".repeat(64)
const otherFingerprint = "b".repeat(64)

test("booting OPM is verified as waiting, then reused; stock discovery still works", async () => {
  await using fixture = await serviceFixture()
  const file = fixture.registration
  fixture.spawn("starting")
  await fixture.waitForFile()
  const info = { ...(await Bun.file(file).json()), mode: "opm", loaderFingerprint }
  await Bun.write(file, JSON.stringify(info))
  expect(await run(Service.inspectVerified({ file }))).toMatchObject({ info, state: "waiting" })
  await Bun.write(file + ".release", "")
  const options = { file, mode: "opm", version: "test", command: [] } as const
  expect(await run(Service.ensureVerified({ ...options, loaderFingerprint }))).toMatchObject({
    info,
    state: "ready",
  })
  expect(await run(Service.ensureVerified(options))).toMatchObject({ info, state: "ready" })
  expect((await run(Service.discover({ file, version: "test" })))?.url).toBe(info.url)
})

test("guarded reuse rejects legacy or wrong loader fingerprints without touching the owner", async () => {
  await using fixture = await serviceFixture()
  const file = fixture.registration
  const child = fixture.spawn("normal")
  await fixture.waitForFile()
  const info = { ...(await Bun.file(file).json()), mode: "opm" }
  const options = { file, mode: "opm", version: "test", command: fixture.command("record-start") } as const
  await Bun.write(file, JSON.stringify(info))
  expect((await run(Service.inspectVerified({ file })))?.state).toBe("ready")
  await expect(run(Service.ensureVerified(options))).rejects.toThrow("different loader identity")
  await expect(run(Service.ensureVerified({ ...options, loaderFingerprint }))).rejects.toThrow(
    "different loader identity",
  )
  await Bun.write(file, JSON.stringify({ ...info, loaderFingerprint: otherFingerprint }))
  await expect(run(Service.ensureVerified({ ...options, loaderFingerprint }))).rejects.toThrow(
    "different loader identity",
  )
  expect(await Bun.file(file).json()).toEqual({ ...info, loaderFingerprint: otherFingerprint })
  expect(await Bun.file(file + ".started").exists()).toBe(false)
  expect(child.exitCode).toBeNull()
})

test("guarded recruitment requires a selection and surfaces a child failure without registering", async () => {
  await using fixture = await serviceFixture()
  const file = fixture.registration
  const options = { file, mode: "opm", version: "test", command: fixture.command("record-start") } as const
  await expect(run(Service.ensureVerified(options))).rejects.toThrow("requires a selected loader")
  expect(await Bun.file(file + ".started").exists()).toBe(false)
  await expect(
    run(Service.ensureVerified({ ...options, loaderFingerprint, command: fixture.command("stderr-failed") })),
  ).rejects.toThrow("actionable startup failure")
  expect(await Bun.file(file).exists()).toBe(false)
})

test("a fingerprint-only change invalidates both health inspection and approval to stop", async () => {
  await using fixture = await serviceFixture()
  const file = fixture.registration
  const child = fixture.spawn("normal")
  await fixture.waitForFile()
  const original = await Bun.file(file).json()
  const request = { rewrite: false }
  using proxy = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch() {
      if (request.rewrite) await Bun.write(file, JSON.stringify({ ...info, loaderFingerprint: otherFingerprint }))
      return Response.json({ pid: child.pid, version: original.version })
    },
  })
  const info = { ...original, mode: "opm", url: proxy.url.toString(), loaderFingerprint }
  await Bun.write(file, JSON.stringify(info))
  const expected = await run(Service.inspectVerified({ file }))
  if (!expected) throw new Error("missing fixture registration")
  request.rewrite = true
  await expect(run(Service.inspectVerified({ file }))).rejects.toThrow("registration changed during inspection")
  await expect(run(Service.stopVerified({ file, expected }))).rejects.toThrow("no longer owns")
  expect(child.exitCode).toBeNull()
})

test("same-version stock is a conflict; stale approval cannot touch terminals or stop a changed owner", async () => {
  await using fixture = await serviceFixture()
  const file = fixture.registration
  const child = fixture.spawn("handoff")
  await fixture.waitForFile()
  const owner = await run(Service.inspectVerified({ file }))
  if (!owner) throw new Error("missing fixture registration")
  expect(owner.info.mode).toBeUndefined()
  await expect(run(Service.ensureVerified({ file, mode: "opm", version: "old", command: [] }))).rejects.toThrow(
    "not the requested OPM service",
  )
  await Bun.write(file, JSON.stringify({ ...owner.info, mode: "opm" }))
  await expect(run(Service.stopVerified({ file, expected: owner }))).rejects.toThrow("no longer owns")
  expect(await Bun.file(file + ".prepared").exists()).toBe(false)
  expect(child.exitCode).toBeNull()
})

test("invalid registration and unresponsive fixture owner cannot enter recruitment or recovery", async () => {
  await using fixture = await serviceFixture()
  const file = fixture.registration
  const options = withEnsureTiming(
    { file, mode: "opm" as const, version: "test", command: fixture.command("record-start"), loaderFingerprint },
    {
      requestTimeout: 75,
    },
  )
  expect(await run(Service.inspectVerified({ file }))).toBeUndefined()
  await Bun.write(file, "{")
  await expect(run(Service.ensureVerified(options))).rejects.toThrow("Invalid background service registration")
  await unlink(file)
  const child = fixture.spawn("hanging")
  await fixture.waitForFile()
  await expect(run(Service.ensureVerified(options))).rejects.toThrow("Cannot verify background service health")
  expect(await Bun.file(file + ".started").exists()).toBe(false)
  expect(child.exitCode).toBeNull()
})

test("confirmed stop hands off terminals and terminates the verified fixture only", async () => {
  await using fixture = await serviceFixture()
  const file = fixture.registration
  const child = fixture.spawn("handoff")
  await fixture.waitForFile()
  const owner = await run(Service.inspectVerified({ file }))
  if (!owner) throw new Error("missing fixture registration")
  await run(Service.stopVerified({ file, expected: owner }))
  await child.exited
  expect(await Bun.file(file + ".prepared").exists()).toBe(true)
})

test.each([200, 500])(
  "owner change during HTTP %i handoff prevents shutdown, publication and SIGTERM",
  async (status) => {
    await using fixture = await serviceFixture()
    const file = fixture.registration
    const child = fixture.spawn("normal")
    await fixture.waitForFile()
    const original = await Bun.file(file).json()
    const mutations: string[] = []
    using proxy = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        const path = new URL(request.url).pathname
        if (path === "/api/info") return fetch(new URL(path, original.url), { headers: request.headers })
        mutations.push(`${request.method} ${path}`)
        if (path === "/api/experimental/persistent-pty/handoff") {
          await Bun.write(file, JSON.stringify(original))
          return Response.json({ handoff: null }, { status })
        }
        return new Response(null, { status: 404 })
      },
    })
    await Bun.write(file, JSON.stringify({ ...original, url: proxy.url.toString() }))
    const expected = await run(Service.inspectVerified({ file }))
    if (!expected) throw new Error("missing fixture registration")
    await expect(run(Service.stopVerified({ file, expected }))).rejects.toThrow("no longer owns")
    expect(mutations).toEqual(["POST /api/experimental/persistent-pty/handoff"])
    expect((await readdir(fixture.directory)).filter((entry) => entry.includes(".pty-handoff"))).toEqual([])
    expect(child.exitCode).toBeNull()
  },
)

test("stopping a verified booting owner leaves the existing shared ticket alone", async () => {
  await using fixture = await serviceFixture()
  const file = fixture.registration
  const child = fixture.spawn("starting")
  await fixture.waitForFile()
  const expected = await run(Service.inspectVerified({ file }))
  if (!expected || expected.state !== "waiting") throw new Error("missing waiting fixture")
  const ticket = JSON.stringify({
    source: { id: "other-instance", pid: child.pid, url: expected.info.url },
    handoff: null,
    expiresAt: Date.now() + 30_000,
  })
  await Bun.write(file + ".pty-handoff", ticket)
  await run(Service.stopVerified({ file, expected }))
  await child.exited
  expect(await Bun.file(file + ".pty-handoff").text()).toBe(ticket)
})

test("a stock winner appearing after a cold OPM start is never replaced or returned", async () => {
  await using fixture = await serviceFixture()
  const file = fixture.registration
  const starting = run(
    Service.ensureVerified({
      file,
      mode: "opm",
      version: "test",
      command: fixture.command("controlled"),
      loaderFingerprint,
    }),
  )
  await fixture.waitForStarts(1)
  const stock = fixture.spawn("normal")
  await expect(starting).rejects.toThrow("not the requested OPM service")
  expect((await Bun.file(file).json()).pid).toBe(stock.pid)
  expect(stock.exitCode).toBeNull()
})

test("strict replacement rejects an already registered matching owner without recruiting", async () => {
  await using fixture = await serviceFixture()
  const file = fixture.registration
  const incumbent = fixture.spawn("normal")
  await fixture.waitForFile()
  const info = { ...(await Bun.file(file).json()), mode: "opm", loaderFingerprint }
  await Bun.write(file, JSON.stringify(info))
  const options = {
    file,
    mode: "opm",
    version: "test",
    command: fixture.command("record-start"),
    loaderFingerprint,
  } as const

  await expect(run(Service.ensureVerified({ ...options, requireRecruitment: true }))).rejects.toThrow(
    "was not recruited by this launch",
  )
  expect(await run(Service.ensureVerified(options))).toMatchObject({ info, state: "ready" })
  expect(await Bun.file(file + ".started").exists()).toBe(false)
  expect(incumbent.exitCode).toBeNull()
})

test("strict replacement rejects a matching owner that registers while its own contender is live", async () => {
  await using fixture = await serviceFixture()
  const file = fixture.registration
  const starting = run(
    Service.ensureVerified({
      file,
      mode: "opm",
      version: "test",
      loaderFingerprint,
      requireRecruitment: true,
      command: fixture.command("controlled"),
    }),
  )
  const [contender] = await fixture.waitForStarts(1)
  using substitute = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => Response.json({ pid: process.pid, version: "test" }),
  })
  const info = {
    id: "substitute",
    url: substitute.url.toString(),
    password: "fixture-password",
    pid: process.pid,
    version: "test",
    mode: "opm",
    loaderFingerprint,
  }
  expect(contender).not.toBe(info.pid)
  await Bun.write(file + ".substitute", JSON.stringify(info))
  await rename(file + ".substitute", file)
  await expect(starting).rejects.toThrow("was not recruited by this launch")
  expect(await Bun.file(file).json()).toEqual(info)
})
