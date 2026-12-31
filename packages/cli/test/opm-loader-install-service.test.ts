import { NodeFileSystem } from "@effect/platform-node"
import { expect, test } from "bun:test"
import { Effect, type FileSystem } from "effect"
import { serviceFixture, stoppedExitCode } from "../../client/test/fixture/service-fixture"
import { withOpmLaunchLock } from "../src/services/opm-launch-coordination"
import { OpmLoaderInstallService } from "../src/services/opm-loader-install-service"

function run<A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem>) {
  return Effect.runPromise(effect.pipe(Effect.provide(NodeFileSystem.layer)))
}

test("opposing service flags fail before any inspection is needed", async () => {
  await expect(run(OpmLoaderInstallService.explicitChoice({ quit: true, stop: true }))).rejects.toThrow(
    "--stop and --quit cannot be used together",
  )
})

test("missing and verified stock service never need a decision, even with stop or quit flags", async () => {
  await using fixture = await serviceFixture()
  const location = { file: fixture.registration }
  const missing = await run(OpmLoaderInstallService.inspect(location))
  if (missing.type !== "missing") throw new Error("Expected no fixture owner")
  const child = fixture.spawn("handoff")
  await fixture.waitForFile()
  const stock = await run(OpmLoaderInstallService.inspect(location))
  if (stock.type !== "stock") throw new Error("Expected stock fixture owner")
  for (const snapshot of [missing, stock]) {
    for (const flags of [{}, { stop: true }, { quit: true }]) {
      const explicit = await run(OpmLoaderInstallService.explicitChoice(flags))
      expect(await run(OpmLoaderInstallService.decide(snapshot, explicit))).toBe("proceed")
    }
  }
  await run(OpmLoaderInstallService.assertInstallable(location, stock))
  await expect(run(OpmLoaderInstallService.assertInstallable(location, missing))).rejects.toThrow("registered during")
  expect(await Bun.file(location.file + ".prepared").exists()).toBe(false)
  expect(child.exitCode).toBeNull()
})

test("an old OPM owner without a fingerprint requires a decision, and only confirmed stop terminates it", async () => {
  await using fixture = await serviceFixture()
  const location = { file: fixture.registration }
  const child = fixture.spawn("handoff")
  await fixture.waitForFile()
  const registration = Bun.file(location.file)
  const info = { ...(await registration.json()), mode: "opm" }
  await Bun.write(registration, JSON.stringify(info))
  const snapshot = await run(OpmLoaderInstallService.inspect(location))
  if (snapshot.type !== "opm") throw new Error("Expected a verified OPM fixture owner")
  expect(snapshot.owner.info.loaderFingerprint).toBeUndefined()
  const quit = await run(OpmLoaderInstallService.explicitChoice({ quit: true }))
  expect(await run(OpmLoaderInstallService.decide(snapshot, quit))).toBe("quit")
  expect(child.exitCode).toBeNull()
  expect(await registration.json()).toEqual(info)
  const stop = await run(OpmLoaderInstallService.explicitChoice({ stop: true }))
  expect(await run(OpmLoaderInstallService.decide(snapshot, stop))).toBe("stop")
  expect(child.exitCode).toBeNull()
  await run(withOpmLaunchLock(location.file, OpmLoaderInstallService.stopConfirmed(location, snapshot)))
  expect(await child.exited).toBe(stoppedExitCode)
})

test("a change of ID invalidates an approved stop even when PID, URL, version and fingerprint stay the same", async () => {
  await using fixture = await serviceFixture()
  const location = { file: fixture.registration }
  const child = fixture.spawn("handoff")
  await fixture.waitForFile()
  const registration = Bun.file(location.file)
  const info = { ...(await registration.json()), mode: "opm", loaderFingerprint: "a".repeat(64) }
  await Bun.write(registration, JSON.stringify(info))
  const snapshot = await run(OpmLoaderInstallService.inspect(location))
  if (snapshot.type !== "opm") throw new Error("Expected a verified OPM fixture owner")
  expect(await run(OpmLoaderInstallService.decide(snapshot, "stop"))).toBe("stop")
  const replacement = { ...info, id: "replacement-instance" }
  await Bun.write(registration, JSON.stringify(replacement))
  await expect(
    run(withOpmLaunchLock(location.file, OpmLoaderInstallService.stopConfirmed(location, snapshot))),
  ).rejects.toThrow("no longer owns")
  expect(await Bun.file(location.file + ".prepared").exists()).toBe(false)
  expect(await registration.json()).toEqual(replacement)
  expect(child.exitCode).toBeNull()
  await expect(run(OpmLoaderInstallService.assertInstallable(location, { type: "missing" }))).rejects.toThrow(
    "registered during",
  )
})

test("malformed, partially identified and contradictory registrations fail closed", async () => {
  await using fixture = await serviceFixture()
  const location = { file: fixture.registration }
  const child = fixture.spawn("normal")
  await fixture.waitForFile()
  const registration = Bun.file(location.file)
  const info = await registration.json()
  for (const entry of [
    { text: "{", error: "Invalid background service registration" },
    { text: JSON.stringify({ ...info, id: undefined, mode: "opm" }), error: "Cannot verify" },
    {
      text: JSON.stringify({ ...info, loaderFingerprint: "a".repeat(64) }),
      error: "Cannot determine the background service mode",
    },
  ]) {
    await Bun.write(registration, entry.text)
    await expect(run(OpmLoaderInstallService.inspect(location))).rejects.toThrow(entry.error)
    expect(await registration.text()).toBe(entry.text)
  }
  expect(child.exitCode).toBeNull()
})
