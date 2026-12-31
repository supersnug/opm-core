import assert from "node:assert/strict"
import { readlinkSync } from "node:fs"
import { hasHooks, invokeHook } from "@opencode/util/opm-named-hooks"
import { runLoader } from "../../src/services/opm-loader-bootstrap"
import { scanOpmLoaderInventory } from "../../src/services/opm-loader-inventory"
import { OpmTerminalRestart } from "../../src/services/opm-terminal-restart"

const root = process.env.OPM_RESTART_TEST_ROOT!
const owner = "a".repeat(64)
const state = {
  route: { type: "session", sessionID: "ses_restart" } as const,
  draft: {
    cursor: 2,
    prompt: {
      text: "private draft [Pasted]",
      pasted: [{ text: "alpha\nbeta\ngamma", source: { start: 14, end: 22, text: "[Pasted]" } }],
    },
  },
}
const marker = process.env.OPM_TERMINAL_RESTART_FD
const restored = OpmTerminalRestart.take()
assert.equal(OpmTerminalRestart.take(), undefined)
assert(!hasHooks("terminal.prompt.placeholder"))
const inventory = await scanOpmLoaderInventory([root])
assert.equal(inventory.kind, "single")
const contribute = await runLoader({
  directory: inventory.selected.path,
  fingerprint: inventory.groups[0].fingerprint,
  target: "terminal",
  status: (message) => console.log(message),
})
assert(contribute)
assert.equal(
  invokeHook("terminal.prompt.placeholder", ["before"], (text) => text),
  "fresh terminal hook",
)
console.log("pid", process.pid)

if (restored) {
  assert.deepEqual(restored, { owner, state })
  assert.deepEqual(process.argv.slice(2), ["--auto", "--skip-loader-screen"])
  assert(!JSON.stringify(process.env).includes("private draft"))
  assert(!JSON.stringify(process.argv).includes("private draft"))
  try {
    assert.notEqual(readlinkSync(`/proc/self/fd/${marker}`), "/memfd:opm-terminal-restart (deleted)")
  } catch (error) {
    assert(error instanceof Error && "code" in error && error.code === "ENOENT")
  }
  console.log("restored")
} else {
  assert.deepEqual(process.argv.slice(2), ["--prompt", "previous startup prompt", "--continue"])
  assert.throws(
    () => OpmTerminalRestart.stage({ ...state, draft: { ...state.draft, cursor: -1 } }, owner, {}),
    /cannot be preserved/,
  )
  const arm = OpmTerminalRestart.stage(state, owner, { auto: true, skipLoaderScreen: true })
  arm()
  OpmTerminalRestart.runIfArmed()
  assert.fail("the prior runtime must not continue after exec")
}
