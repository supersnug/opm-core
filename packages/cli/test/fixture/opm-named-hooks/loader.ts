import { appendFile } from "node:fs/promises"
import type { OpmLoaderContext } from "../../../src/services/opm-loader-bootstrap"

export async function bootstrap(context: OpmLoaderContext) {
  if (context.target === "terminal") {
    context.registerHook({
      target: "terminal.prompt.placeholder",
      phase: "before",
      run: () => ["OPM Hook Prompt"],
    })
  }
  if (context.target === "service") {
    context.registerHook({
      target: "service.session.readTitle",
      phase: "replace",
      async run(_args, callOriginal) {
        return `OPM Hook: ${await callOriginal()}`
      },
    })
  }
  await appendFile(
    "/work/control/named-hooks.jsonl",
    JSON.stringify({ target: context.target, pid: process.pid }) + "\n",
  )
}
