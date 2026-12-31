import { invokeHook } from "@opencode/util/opm-named-hooks"
import { runLoader } from "../../src/services/opm-loader-bootstrap"

const placeholder = () => invokeHook("terminal.prompt.placeholder", ["original"], (example) => example)

await runLoader({
  directory: process.argv[2],
  fingerprint: process.argv[3],
  target: "terminal",
  status(message) {
    console.log(message)
    console.log(`staged: ${placeholder()}`)
  },
})
console.log(`committed: ${placeholder()}`)
