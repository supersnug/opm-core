import { NodeFileSystem } from "@effect/platform-node"
import { Service } from "@opencode/client/effect/service"
import { expect, test } from "bun:test"
import { Effect, Fiber } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { TestClock } from "effect/testing"
import { randomUUID } from "node:crypto"
import { readdir } from "node:fs/promises"
import path from "node:path"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { testEffect } from "../../core/test/lib/effect"
import { OpmLoaderBackup } from "../src/services/opm-loader-backup"

test("the verified OPM instance acknowledges receipt without saving a backup", async () => {
  await using fixture = await backupFixture()
  expect(await fixture.request()).toBe("acknowledged-not-saved")
  expect(fixture.calls()).toBe(1)
  expect(await Bun.file(fixture.file).text()).toBe(fixture.registration)
  expect(await readdir(path.dirname(fixture.file))).toEqual(["service.json"])
})

test("never sends a private request to a verified stock owner", async () => {
  await using fixture = await backupFixture({ stock: true })
  expect(await fixture.request()).toBe("unsupported")
  expect(fixture.calls()).toBe(0)
})

test("an unimplemented private route does not acknowledge the request", async () => {
  await using fixture = await backupFixture({ beforeReply: () => new Response(null, { status: 404 }) })
  expect(await fixture.request()).toBe("unsupported")
  expect(fixture.calls()).toBe(1)
})

test("the service rejects a signed request naming a different instance", async () => {
  await using fixture = await backupFixture({ wrongInstance: true })
  expect(await fixture.request()).toBe("unverified-owner")
  expect(fixture.calls()).toBe(1)
})

test("knowing the instance ID does not grant access to the private route", async () => {
  await using fixture = await backupFixture()
  const response = await fetch(new URL("/api/internal/opm/loader-backup", fixture.url), {
    method: "POST",
    headers: {
      "x-opm-instance": fixture.id,
      "x-opm-backup-nonce": randomUUID(),
      "x-opm-backup-proof": "a".repeat(64),
    },
  })
  expect(response.status).toBe(401)
  expect(response.headers.has("x-opm-backup-proof")).toBe(false)
})

test("a reflected request is not an acknowledgement even with the correct status", async () => {
  let hasAuthorization: boolean | undefined
  await using fixture = await backupFixture({
    beforeReply: (request) => {
      hasAuthorization = request.headers.has("authorization")
      return new Response(null, {
        status: 204,
        headers: { "x-opm-backup-proof": request.headers.get("x-opm-backup-proof") ?? "" },
      })
    },
  })
  expect(await fixture.request()).toBe("refused")
  expect(hasAuthorization).toBe(false)
})

test("a valid acknowledgement from a previous request cannot acknowledge a fresh request", async () => {
  let first: Response | undefined
  await using fixture = await backupFixture({
    beforeReply: async (_request, reply) => (first ??= await reply()).clone(),
  })
  expect(await fixture.request()).toBe("acknowledged-not-saved")
  expect(await fixture.request()).toBe("refused")
})

test("a changed registration before the request leaves the listener untouched", async () => {
  await using fixture = await backupFixture()
  await Bun.write(fixture.file, JSON.stringify({ ...JSON.parse(fixture.registration), id: randomUUID() }))
  expect(await fixture.request()).toBe("unverified-owner")
  expect(fixture.calls()).toBe(0)
})

test("a changed registration invalidates a genuine acknowledgement", async () => {
  await using fixture = await backupFixture({
    beforeReply: async (_request, reply, file) => {
      const response = await reply()
      await Bun.write(file, JSON.stringify({ ...(await Bun.file(file).json()), id: randomUUID() }))
      return response
    },
  })
  expect(await fixture.request()).toBe("unverified-owner")
  expect(fixture.calls()).toBe(1)
})

testEffect(NodeFileSystem.layer).effect(
  "a silent listener reaches the backup request deadline",
  Effect.gen(function* () {
    const received = Promise.withResolvers<void>()
    const release = Promise.withResolvers<Response>()
    const fixture = yield* Effect.acquireRelease(
      Effect.promise(() =>
        backupFixture({
          beforeReply: () => {
            received.resolve()
            return release.promise
          },
        }),
      ),
      (fixture) =>
        Effect.promise(() => {
          release.resolve(new Response(null, { status: 503 }))
          return fixture[Symbol.asyncDispose]()
        }),
    )
    const pending = yield* Effect.forkChild(fixture.effect, { startImmediately: true })
    yield* Effect.promise(() => received.promise)
    yield* TestClock.adjust("2 seconds")
    expect(yield* Fiber.join(pending)).toBe("timed-out")
  }),
)

async function backupFixture(options?: {
  readonly stock?: boolean
  readonly beforeReply?: (
    request: Request,
    reply: () => Promise<Response>,
    file: string,
  ) => Response | Promise<Response>
  readonly wrongInstance?: boolean
}) {
  const directory = await tmpdir("opm-backup-request-")
  const file = path.join(directory.path, "service.json")
  const owner = { id: randomUUID(), password: randomUUID(), pid: process.pid, version: "test" }
  const handle = OpmLoaderBackup.handler({
    instanceID: options?.wrongInstance ? randomUUID() : owner.id,
    password: owner.password,
  })(Effect.succeed(HttpServerResponse.empty({ status: 404 })))
  let calls = 0
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (new URL(request.url).pathname === "/api/info") {
        if (
          request.headers.get("authorization") !==
          "Basic " + Buffer.from(`opencode:${owner.password}`).toString("base64")
        )
          return new Response(null, { status: 401 })
        return Response.json({ pid: owner.pid, version: owner.version })
      }
      calls++
      const reply = async () =>
        HttpServerResponse.toWeb(
          await Effect.runPromise(
            handle.pipe(Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(request))),
          ),
        )
      return options?.beforeReply ? options.beforeReply(request, reply, file) : reply()
    },
  })
  const dispose = async () => {
    await server.stop(true)
    await directory[Symbol.asyncDispose]()
  }
  try {
    const registration = JSON.stringify({
      ...owner,
      url: server.url.toString(),
      mode: options?.stock ? undefined : "opm",
      loaderFingerprint: options?.stock ? undefined : "a".repeat(64),
    })
    await Bun.write(file, registration)
    const expected = await Effect.runPromise(
      Service.inspectVerified({ file }).pipe(Effect.provide(NodeFileSystem.layer)),
    )
    if (!expected) throw new Error("Missing fixture owner")
    const effect = OpmLoaderBackup.request({ file, expected })
    return {
      file,
      id: owner.id,
      url: server.url,
      registration,
      calls: () => calls,
      effect,
      request: () => Effect.runPromise(effect.pipe(Effect.provide(NodeFileSystem.layer))),
      [Symbol.asyncDispose]: dispose,
    }
  } catch (failure) {
    await dispose()
    throw failure
  }
}
