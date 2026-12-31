import { appendFile } from "node:fs/promises"
import { revision, untilReleased } from "./program/fixture.ts"

type Context = {
  target: "service" | "terminal"
  status: (message: string) => void
  duplicateCopies?: number
}

const directory = import.meta.dir
const control = "/work/control"
const marker = (target: string, phase: string, context?: Context) =>
  appendFile(
    `${control}/events.jsonl`,
    JSON.stringify({
      target,
      phase,
      revision,
      directory,
      pid: process.pid,
      ...(context && Object.hasOwn(context, "duplicateCopies")
        ? { duplicateCopies: context.duplicateCopies ?? null }
        : {}),
    }) + "\n",
  )

await marker("module", "import")

export async function bootstrap(context: Context) {
  await marker(context.target, "entered", context)
  if (context.target === "service" && process.env.OPENCODE_INTERNAL_OPM_LOADER !== undefined)
    throw new Error("Reserved loader handoff unexpectedly exposed to the service loader")
  if (context.target === "service" && (await Bun.file(`${control}/emit-raw-service-output`).exists())) {
    process.stdout.write("FixtureRawServiceStdout\n")
    process.stderr.write("FixtureRawServiceStderr\n")
  }
  context.status(`Fixture ${context.target} bootstrap`)
  await untilReleased(control, context.target)
  if (await Bun.file(`${control}/throw-${context.target}`).exists()) {
    await marker(context.target, "throwing")
    throw new Error(`Fixture ${context.target} bootstrap failure`)
  }
  await marker(context.target, "returned", context)
}
