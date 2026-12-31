import { isUtf8 } from "node:buffer"
import { randomBytes } from "node:crypto"
import { writeSync } from "node:fs"
import { stripVTControlCharacters } from "node:util"

export const envKey = "OPENCODE_INTERNAL_OPM_BOOTSTRAP_PROGRESS"

const marker = "\x1eopm-bootstrap:1:"
const hidden = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu
const maxLength = 160
const maxBytes = maxLength * 4
const maxUpdates = 32

/** Consume the handoff before importing the loader or applying the saved environment. */
export function take() {
  const nonce = process.env[envKey]
  delete process.env[envKey]
  if (nonce === undefined || !/^[0-9a-f]{32}$/u.test(nonce)) return undefined
  let remaining = maxUpdates
  let latest = ""
  return (input: string) => {
    if (remaining === 0) return
    const status = stripVTControlCharacters(input.slice(0, 1024))
      .replace(hidden, " ")
      .trim()
      .slice(0, maxLength)
      .trimEnd()
    if (!status || status === latest) return
    latest = status
    remaining--
    try {
      writeSync(2, `${marker}${nonce}:${status}\n`)
    } catch {
      // The recruiting terminal can disappear mid-bootstrap. Status must not fail the service.
    }
  }
}

/** Called afresh by the client only when it spawns an actual contender. */
export function observe(status: (message: string) => void) {
  return () => {
    const nonce = randomBytes(16).toString("hex")
    const prefix = Buffer.from(`${marker}${nonce}:`)
    const frame = Buffer.alloc(maxBytes)
    let matched = 0
    let size = 0
    let remaining = maxUpdates
    return {
      env: { [envKey]: nonce },
      stderr(chunk: Buffer, diagnostic: (chunk: Buffer) => void) {
        let offset = 0
        while (offset < chunk.length) {
          if (matched === prefix.length) {
            const newline = chunk.indexOf(0x0a, offset)
            const end = newline < 0 ? chunk.length : newline
            if (size + end - offset <= maxBytes) chunk.copy(frame, size, offset, end)
            size = Math.min(maxBytes + 1, size + end - offset)
            if (newline < 0) return

            const text = frame.subarray(0, size)
            const display = remaining > 0 && size > 0 && size <= maxBytes && isUtf8(text) ? text.toString("utf8") : ""
            size = 0
            matched = 0
            offset = newline + 1
            if (!display || display.length > maxLength || display !== display.trim() || display.search(hidden) >= 0)
              continue
            remaining--
            try {
              status(display)
            } catch {
              // A renderer failure is not a subprocess failure and must not escape a stream callback.
            }
            continue
          }

          if (matched === 0) {
            const start = chunk.indexOf(prefix[0], offset)
            const end = start < 0 ? chunk.length : start
            if (end > offset) diagnostic(chunk.subarray(offset, end))
            offset = end
            if (start < 0) return
          }
          while (offset < chunk.length && matched < prefix.length && chunk[offset] === prefix[matched]) {
            offset++
            matched++
          }
          if (matched === prefix.length || offset === chunk.length) continue
          if (matched > 0) diagnostic(prefix.subarray(0, matched))
          // Recheck the mismatching byte: it could be the start of a different frame.
          matched = 0
        }
      },
      end(diagnostic: (chunk: Buffer) => void) {
        if (matched > 0 && matched < prefix.length) diagnostic(prefix.subarray(0, matched))
      },
    }
  }
}

export * as OpmBootstrapProgress from "./opm-bootstrap-progress"
