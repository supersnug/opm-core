import { expect, test } from "bun:test"
import { visualInput } from "./opm-smoke-visual-input"

test.each([
  "\x1d",
  "\x1b[93;5u",
  "\x1b[93;5:1u",
  "\x1b[93::93;5u",
  "\x1b[93:125:93;5:1;93u",
  "\x1b[93;69u",
  "\x1b[93;133u",
  "\x1b[93;197u",
  "\x1b[27;5;93~",
])("press %j aborts even across a read boundary", (key) => {
  const bytes = Buffer.from(key)
  for (let split = 0; split < bytes.length; split++) {
    let aborted = 0
    const forwarded: Uint8Array[] = []
    const input = visualInput(
      (bytes) => forwarded.push(bytes),
      () => aborted++,
    )
    if (split) input(bytes.subarray(0, split))
    expect(aborted).toBe(0)
    input(bytes.subarray(split))
    expect(aborted).toBe(1)
    expect(Buffer.concat(forwarded)).toEqual(bytes.subarray(0, split))
  }
})

test("passes Escape, palette input, unrelated CSI, releases, repeats and UTF-8 through unchanged", () => {
  const chunks = [
    "\x1b",
    "\x10",
    "]",
    "\x1b[93;5:2u",
    "\x1b[93;5:3u",
    "\x1b[43::93;5u",
    "\x1b[91;5;93u",
    "\x1b[93;6u",
    "\x1b[27;6;93~",
    "\x1b[93",
    "not CSI",
    ";5u",
    "\x1b[1;3B",
    "Unicode → Α",
  ].map((text) => Buffer.from(text))
  const forwarded: Uint8Array[] = []
  const input = visualInput(
    (bytes) => forwarded.push(bytes),
    () => {
      throw new Error("Unrelated input aborted")
    },
  )
  for (const chunk of chunks) {
    input(chunk)
    expect(forwarded.at(-1)).toBe(chunk)
  }
  expect(forwarded).toEqual(chunks)
})
