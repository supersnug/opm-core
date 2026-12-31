import { NodeFileSystem } from "@effect/platform-node"
import { Service } from "@opencode/client/effect/service"
import { expect, test } from "bun:test"
import { Deferred, Effect, Fiber, FileSystem } from "effect"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { withOpmBootstrapLock, withOpmLaunchLock } from "../src/services/opm-launch-coordination"
import { ServerConnection } from "../src/services/server-connection"
import { OPENCODE_VERSION } from "../src/version"

const fingerprint = "a".repeat(64)
const otherFingerprint = "b".repeat(64)

test("a cold caller classifies a late verified conflict without recruiting or changing the owner", async () => {
  await withOwner(async (fixture) => {
    const starts: string[] = []
    const options = { file: fixture.file, command: [], onStart: () => starts.push("start") }
    const loser = fixture.run(
      ServerConnection.resolveOpm(options, { directory: "/unused/opm", fingerprint: otherFingerprint }),
    )
    await expect(loser).rejects.toBeInstanceOf(ServerConnection.OpmLaunchConflict)
    await expect(loser).rejects.toMatchObject({
      kind: "opm",
      owner: { info: { id: "original", pid: process.pid, loaderFingerprint: fingerprint } },
    })
    const joined = await fixture.run(ServerConnection.resolveOpm(options, { directory: "/unused/opm", fingerprint }))
    expect(await fixture.run(joined.service.reconnect())).toEqual(joined.endpoint)
    expect(starts).toEqual([])
  })
})

test("a cold caller leaves an ambiguous registration untouched and does not recruit", async () => {
  await withOwner(async (fixture) => {
    const starts: string[] = []
    await writeFile(fixture.file, "{")
    await expect(
      fixture.run(
        ServerConnection.resolveOpm(
          { file: fixture.file, command: [], onStart: () => starts.push("start") },
          { directory: "/unused/opm", fingerprint },
        ),
      ),
    ).rejects.toThrow("Invalid background service registration")
    expect(starts).toEqual([])
    expect(await Bun.file(fixture.file).text()).toBe("{")
  })
})

test("reconnect rejects a different registration even if host, credential, pid, version, and fingerprint match", async () => {
  await withOwner(async (fixture) => {
    const owner = await fixture.run(Service.inspectVerified({ file: fixture.file }))
    if (!owner) throw new Error("Fixture did not register")
    const joined = await fixture.run(
      ServerConnection.resolveOpm(
        { file: fixture.file, command: [] },
        { directory: "/unused/opm", fingerprint },
        owner,
      ),
    )
    expect(await fixture.run(joined.service.reconnect())).toEqual(joined.endpoint)
    await fixture.register("replacement")
    await expect(fixture.run(joined.service.reconnect())).rejects.toThrow("no longer owns")
    await expect(
      fixture.run(
        ServerConnection.resolveOpm(
          { file: fixture.file, command: [] },
          { directory: "/unused/opm", fingerprint },
          { ...owner, state: "waiting" },
        ),
      ),
    ).rejects.toThrow("no longer owns")
  })
})

test("managed lifecycle refuses a changed owner and never recruits after a successful verified stop", async () => {
  const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], { stdout: "ignore" })
  try {
    await withOwner(async (fixture) => {
      const options = { file: fixture.file, command: [] }
      const joined = await fixture.run(ServerConnection.resolveOpm(options, { directory: "/unused/opm", fingerprint }))
      const stream = await fixture.run(joined.service.streamOwner())
      await fixture.register("replacement")
      await expect(fixture.run(joined.service.restart())).rejects.toThrow("no longer owns")
      await expect(fixture.run(joined.service.stop())).rejects.toThrow("no longer owns")
      expect(child.exitCode).toBeNull()
      expect(child.signalCode).toBeNull()
      expect((await Bun.file(fixture.file).json()).id).toBe("replacement")

      const replacement = await fixture.run(
        ServerConnection.resolveOpm(options, { directory: "/unused/opm", fingerprint }),
      )
      await fixture.run(replacement.service.stop())
      await child.exited
      await expect(fixture.run(replacement.service.reconnect())).rejects.toThrow("stopped by this terminal")
      await expect(fixture.run(replacement.service.restart())).rejects.toThrow("stopped by this terminal")
      await expect(fixture.run(stream.verify())).rejects.toThrow("no longer owns")
    }, child.pid)
  } finally {
    child.kill()
    await child.exited
  }
})

test("launch and bootstrap have separate locks, but the same phase excludes a second mutation", async () => {
  await withOwner(async (fixture) => {
    await fixture.run(
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const order: string[] = []
        const first = yield* withOpmLaunchLock(
          fixture.file,
          Effect.gen(function* () {
            order.push("launch")
            yield* Deferred.succeed(entered, undefined)
            yield* Deferred.await(release)
            order.push("release launch")
          }),
        ).pipe(Effect.forkChild({ startImmediately: true }))
        yield* Deferred.await(entered)
        const second = yield* withOpmLaunchLock(
          fixture.file,
          Effect.sync(() => order.push("second launch")),
        ).pipe(Effect.forkChild({ startImmediately: true }))
        yield* withOpmBootstrapLock(
          fixture.file,
          Effect.sync(() => order.push("bootstrap")),
        ).pipe(Effect.timeout("3 seconds"))
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(first)
        yield* Fiber.join(second)
        expect(order).toEqual(["launch", "bootstrap", "release launch", "second launch"])
      }),
    )
  })
})

test("releasing bootstrap exclusion does not finalize registrations in the server's scope", async () => {
  await withOwner(async (fixture) => {
    const finalizers: string[] = []
    await fixture.run(
      Effect.scoped(
        Effect.gen(function* () {
          yield* withOpmBootstrapLock(
            fixture.file,
            Effect.addFinalizer(() => Effect.sync(() => finalizers.push("registration"))),
          )
          yield* withOpmBootstrapLock(fixture.file, Effect.void).pipe(Effect.timeout("3 seconds"))
          expect(finalizers).toEqual([])
        }),
      ),
    )
    expect(finalizers).toEqual(["registration"])
  })
})

async function withOwner(
  action: (fixture: {
    file: string
    register: (id: string) => Promise<void>
    run: <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem>) => Promise<A>
  }) => Promise<void>,
  pid = process.pid,
) {
  const root = await mkdtemp(path.join(os.tmpdir(), "opm-launch-coordination-"))
  const file = path.join(root, "state", "service.json")
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const target = new URL(request.url).pathname
      if (target === "/api/info") return Response.json({ version: OPENCODE_VERSION, pid })
      if (target === "/api/experimental/persistent-pty/handoff") return Response.json({ handoff: null })
      return new Response(null, { status: 404 })
    },
  })
  const register = (id: string) =>
    writeFile(
      file,
      JSON.stringify({
        id,
        mode: "opm",
        version: OPENCODE_VERSION,
        url: server.url.toString(),
        password: "fixture-password",
        pid,
        loaderFingerprint: fingerprint,
      }),
    )
  try {
    await mkdir(path.dirname(file))
    await register("original")
    await action({
      file,
      register,
      run: (effect) => Effect.runPromise(Effect.provide(effect, NodeFileSystem.layer)),
    })
  } finally {
    await server.stop(true)
    await rm(root, { recursive: true, force: true })
  }
}
