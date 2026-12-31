// Remember a bounded prefix across reads without delaying Escape or changing passthrough bytes.
export function visualInput(forward: (bytes: Uint8Array) => void, abort: () => void) {
  let prefix = ""
  return (bytes: Uint8Array) => {
    const text = prefix + Buffer.from(bytes).toString("latin1")
    const kittyPress = /\x1b\[93(?::[0-9]+(?::[0-9]+)?|::[0-9]+)?;([0-9]+)(?::1)?(?:;[0-9]+(?::[0-9]+)*)?u/g
    if (
      text.includes("\x1d") ||
      text.includes("\x1b[27;5;93~") ||
      [...text.matchAll(kittyPress)].some(([, encoded]) => {
        const mask = Number(encoded) - 1
        // Ignore Caps Lock and Num Lock, but reject any other modifier and non-press events.
        return mask <= 196 && (mask & ~(64 | 128)) === 4
      })
    ) {
      prefix = ""
      abort()
      return
    }
    // A possible sequence starts at the last Escape; keep at most 96 bytes.
    const escape = text.lastIndexOf("\x1b")
    const tail = escape < 0 || text.length - escape > 96 ? "" : text.slice(escape)
    prefix = /^\x1b(?:\[[0-9:;]*)?$/.test(tail) ? tail : ""
    forward(bytes)
  }
}
