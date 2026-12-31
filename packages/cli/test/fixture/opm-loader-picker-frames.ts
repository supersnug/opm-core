import { CliRenderer, CliRenderEvents, RGBA, TextAttributes } from "@opentui/core"

// This preload runs only in the integration-test child. Read the cells after the native frame
// event so a differential repaint cannot hide the selected label or race the next keypress.
const highlight = RGBA.fromHex("#23344b")
const white = RGBA.fromHex("#ffffff")
const gray = RGBA.fromHex("#808080")
const amber = RGBA.fromHex("#f5a742")
const emit = CliRenderer.prototype.emit
CliRenderer.prototype.emit = function (event, ...args) {
  const handled = emit.call(this, event, ...args)
  if (event === CliRenderEvents.FRAME) {
    const lines = this.currentRenderBuffer.getSpanLines()
    const text = lines
      .map((line) =>
        line.spans
          .map((span) => span.text)
          .join("")
          .trimEnd(),
      )
      .join("\n")
    const focus = lines
      .map((line) =>
        line.spans
          .filter((span) => span.bg.equals(highlight))
          .map((span) => span.text)
          .join("")
          .trim(),
      )
      .join("")
    const styled = lines.map(({ spans }) => {
      const matching = (color: RGBA, bold = false) =>
        spans
          .filter((span) => span.fg.equals(color) && (!bold || (span.attributes & TextAttributes.BOLD) !== 0))
          .map((span) => span.text)
          .join("")
          .trim()
      return { heading: matching(white, true), detail: matching(gray), warning: matching(amber, true) }
    })
    process.stderr.write(
      `\x1b]777;opm-picker-frame:${Buffer.from(JSON.stringify({ text, focus, styled })).toString("base64")}\x07`,
    )
  }
  return handled
}
