import { appendFile } from "node:fs/promises"
import type { OpmLoaderContext } from "../../../src/services/opm-loader-bootstrap"

const directory = import.meta.dir
const control = "/work/control"
const record = (target: string, phase: string) =>
  appendFile(
    `${control}/events.jsonl`,
    JSON.stringify({ target, phase, revision: "screen", directory, pid: process.pid }) + "\n",
  )

await record("module", "import")

export async function bootstrap(context: OpmLoaderContext) {
  await record(context.target, "entered")
  context.status(`Fixture ${context.target} bootstrap`)
  const deadline = Date.now() + 20_000
  while (!(await Bun.file(`${control}/release-${context.target}`).exists())) {
    if (Date.now() >= deadline) throw new Error(`Fixture timed out waiting for release-${context.target}`)
    await Bun.sleep(20)
  }
  if (await Bun.file(`${control}/throw-${context.target}`).exists()) {
    await record(context.target, "throwing")
    throw new Error(`Fixture ${context.target} bootstrap failure`)
  }
  await record(context.target, "returned")
}
