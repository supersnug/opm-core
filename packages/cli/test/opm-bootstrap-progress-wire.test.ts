import { NodeFileSystem } from "@effect/platform-node"
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { Service } from "@opencode/client/effect/service"
import path from "node:path"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { OpmBootstrapProgress } from "../src/services/opm-bootstrap-progress"
import { isolatedEnv } from "./fixture/environment"

test("demultiplexes split frames, keeps ordinary diagnostics and isolates contenders", () => {
  const updates: string[] = []
  const factory = OpmBootstrapProgress.observe((message) => updates.push(message))
  const source = factory()
  const other = factory()
  const wire = (nonce: string, text: string) => Buffer.from(`\x1eopm-bootstrap:1:${nonce}:${text}`)
  const nonce = source.env[OpmBootstrapProgress.envKey]
  const otherFrame = wire(other.env[OpmBootstrapProgress.envKey], "other contender\n")
  const shown = wire(nonce, "Preparing café 🚀\n")
  const trailing = Buffer.from("\x1eopm-boot")
  const output: Buffer[] = []
  const append = (bytes: Buffer) => output.push(bytes)

  // Exercise marker, nonce, non-ASCII payload and LF split at every byte; regular output need not end in LF.
  for (const byte of Buffer.concat([Buffer.from("first"), otherFrame, shown, Buffer.from("last"), trailing])) {
    source.stderr(Buffer.from([byte]), append)
  }
  source.end(append)
  expect(updates).toEqual(["Preparing café 🚀"])
  expect(Buffer.concat(output)).toEqual(
    Buffer.concat([Buffer.from("first"), otherFrame, Buffer.from("last"), trailing]),
  )
})

test("ignores invalid or oversized frames, recovers after LF and bounds delivered updates", () => {
  const updates: string[] = []
  const source = OpmBootstrapProgress.observe((message) => updates.push(message))()
  const prefix = `\x1eopm-bootstrap:1:${source.env[OpmBootstrapProgress.envKey]}:`
  const output: Buffer[] = []
  const append = (bytes: Buffer) => output.push(bytes)
  source.stderr(Buffer.from(`${prefix}\x1b[31mno\n${prefix}bidi\u202eno\n${prefix}`), append)
  source.stderr(Buffer.from([0xff, 0x0a]), append)
  source.stderr(Buffer.from(`${prefix}${"x".repeat(100_000)}`), append)
  source.stderr(Buffer.from(`\n${prefix}resumed\n`), append)
  source.stderr(Buffer.from(Array.from({ length: 35 }, (_, i) => `${prefix}step ${i}\n`).join("")), append)
  source.stderr(Buffer.from(`${prefix}incomplete`), append)
  source.end(append)
  expect(updates).toEqual(["resumed", ...Array.from({ length: 31 }, (_, i) => `step ${i}`)])
  expect(output).toEqual([])
})

test("the recruited child reports live sanitized status without registering; failures keep normal stderr", async () => {
  await using dir = await tmpdir("opm-progress-wire-")
  const file = path.join(dir.path, "service.json")
  const release = `${file}.release`
  const received = Promise.withResolvers<string>()
  const module = import.meta.resolve("../src/services/opm-bootstrap-progress.ts")
  const result = Effect.runPromise(
    Service.ensureVerified({
      file,
      mode: "opm",
      version: "progress-fixture",
      loaderFingerprint: "a".repeat(64),
      env: Object.fromEntries(Object.entries(isolatedEnv(dir.path)).map(([key, value]) => [key, value ?? ""])),
      bootstrapProgress: OpmBootstrapProgress.observe(received.resolve),
      command: [
        process.execPath,
        "--no-env-file",
        "--eval",
        `
          import { OpmBootstrapProgress } from ${JSON.stringify(module)}
          import { writeSync } from "node:fs"
          const status = OpmBootstrapProgress.take()
          if (!status || process.env[OpmBootstrapProgress.envKey] !== undefined) throw Error("handoff not consumed")
          writeSync(2, "earlier diagnostic (no newline)")
          status("\\x1b[32mPreparing the service…\\x1b[0m\\u202e\\nnext")
          const release = Bun.file(${JSON.stringify(release)})
          const deadline = Date.now() + 10_000
          while (!(await release.exists()) && Date.now() < deadline) await Bun.sleep(10)
          writeSync(2, "\\nlater diagnostic\\n")
          process.exit(await release.exists() ? 7 : 8)
        `,
      ],
    }).pipe(Effect.provide(NodeFileSystem.layer)),
  ).then(
    (owner) => ({ owner }),
    (error: unknown) => ({ error }),
  )
  try {
    expect(await Promise.race([received.promise, result])).toBe("Preparing the service…  next")
    expect(await Bun.file(file).exists()).toBe(false)
  } finally {
    await Bun.write(release, "")
    const outcome = await result
    expect(outcome).toHaveProperty("error")
    if ("error" in outcome) {
      const message = String(outcome.error)
      expect(message).toContain("Server process exited with code 7")
      expect(message).toContain("earlier diagnostic (no newline)\nlater diagnostic")
      expect(message).not.toContain("Preparing the service")
      expect(message).not.toContain("opm-bootstrap:")
    }
  }
})
