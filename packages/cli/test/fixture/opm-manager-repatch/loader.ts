import { appendFileSync, existsSync } from "node:fs"
import type { OpmLoaderContext } from "../../../src/services/opm-loader-bootstrap"

const control = "/work/control"
let activations = 0

export async function bootstrap(context: OpmLoaderContext) {
  const sequence = ++activations
  const record = (phase: "bootstrap" | "hook-registered" | "terminal-hook") =>
    appendFileSync(
      `${control}/manager-activation.jsonl`,
      JSON.stringify({ target: context.target, pid: process.pid, sequence, phase, args: process.argv.slice(2) }) + "\n",
    )
  record("bootstrap")
  if (context.target === "terminal") {
    if (existsSync(`${control}/fail-manager-bootstrap`)) throw new Error("PRIVATE_MANAGER_FAILURE_SENTINEL")
    let reported = false
    context.registerHook({
      target: "terminal.prompt.placeholder",
      phase: "replace",
      run() {
        if (!reported) {
          reported = true
          record("terminal-hook")
        }
        return 'Ask anything… "Repatch fixture"'
      },
    })
    record("hook-registered")
  }
  // Staged by the Manager walkthrough next to this wrapper.
  const { bootstrap: actual } = await import(`${import.meta.dir}/base-loader.ts`)
  await actual(context)
}
