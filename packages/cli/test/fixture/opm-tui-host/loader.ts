import type { OpmLoaderContext } from "../../../src/services/opm-loader-bootstrap"
import type { TuiHost } from "@opencode/tui"

export function bootstrap(context: OpmLoaderContext) {
  if (context.target !== "terminal") return
  context.registerTuiSetup((host) => {
    let opened = 0
    host.registerCommand({
      id: "opm.fixture.host-demo",
      title: "Open OPM Host Demo",
      group: "OPM",
      bind: "shift+space",
      run() {
        const menu = ++opened
        const session = host.activeSession()?.id
        host.fullscreen.push((view) => {
          view.text({ content: `OPM Host Menu ${menu}` })
          view.text({ content: session ?? "(No active session)" })
          let play = false
          const choices = view.text({ content: "" })
          const paint = () => {
            choices.content = `${play ? " " : ">"} Back to OpenCode\n${play ? ">" : " "} Play fullscreen animation`
          }
          paint()
          view.onKey((event) => {
            if (event.name === "down") play = true
            if (event.name === "up") play = false
            if (event.name === "return") {
              if (play) animate(host)
              else view.dismiss()
              return
            }
            paint()
          })
        })
      },
    })
  })
}

function animate(host: TuiHost) {
  host.fullscreen.push((view) => {
    // Keep the frames below the menu and on distinct rows so each marker is fully repainted.
    const frame = view.text({ marginTop: 5, content: "ABYSS FRAME\n\n     .     .\n   .    *    ." })
    if (process.env.OPM_TUI_HOST_SMOKE_THROW === "1") {
      view.onKey((event) => {
        if (event.name === "!") throw new Error("Disposable OPM TUI host fixture failure")
      })
      return
    }
    let elapsed = 0
    let lumen = false
    view.onFrame(30, (deltaMs) => {
      elapsed += deltaMs
      if (!lumen && elapsed >= 450) {
        frame.content = "\nLUMEN FRAME\n\n     \\ | /\n   --- * ---\n     / | \\"
        elapsed = 0
        lumen = true
        return
      }
      if (lumen && elapsed >= 450) view.dismiss()
    })
  })
}
