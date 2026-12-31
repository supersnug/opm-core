export const revision = "alpha"

export async function untilReleased(control: string, target: "service" | "terminal") {
  const deadline = Date.now() + 20_000
  do {
    if (await Bun.file(`${control}/release-${target}`).exists()) return
    await Bun.sleep(20)
  } while (Date.now() < deadline)
  throw new Error(`Fixture timed out waiting for release-${target}`)
}
