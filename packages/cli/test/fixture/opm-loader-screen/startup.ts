import { appendFileSync } from "node:fs"
import type { OpmLoaderStartup } from "../../../src/services/opm-loader-bootstrap"

const control = "/work/control"
appendFileSync(`${control}/loader-screen-imports`, `${process.pid}\n`)

export const startup: OpmLoaderStartup = async (host) => {
  const record = (phase: "mounted" | "disposed") =>
    appendFileSync(
      `${control}/loader-screen.jsonl`,
      JSON.stringify({ phase, pid: process.pid, width: host.renderer.width, height: host.renderer.height }) + "\n",
    )
  record("mounted")
  host.onCleanup(() => record("disposed"))
  host.root.backgroundColor = "#111e31"
  const addRow = (id: string, top: number, content: string) =>
    host.text({ id, top, left: 3, content, position: "absolute", fg: "#edf6ff", wrapMode: "none" })
  const marker = addRow("fixture-preparing", 2, "Preparing fixture startup screen")
  const deadline = Date.now() + 20_000
  while (!(await Bun.file(`${control}/release-screen`).exists())) {
    if (host.signal.aborted) return
    if (Date.now() >= deadline) throw new Error("Fixture timed out waiting for release-screen")
    await Bun.sleep(20)
  }
  if (host.signal.aborted) return
  if (await Bun.file(`${control}/throw-screen`).exists()) throw new Error("Fixture startup screen failure")
  if (host.signal.aborted) return
  marker.visible = false
  addRow("fixture-loader", 4, "OPM Fixture Startup")
  const stage = addRow("fixture-stage", 6, "")
  const service = addRow("fixture-service", 8, "")
  const terminal = addRow("fixture-terminal", 10, "")
  host.onProgress((event) => {
    if (event.type === "stage") stage.content = `Stage: ${event.stage}`
    if (event.type === "service") service.content = event.message
    if (event.type === "terminal") terminal.content = event.message
  })
}
