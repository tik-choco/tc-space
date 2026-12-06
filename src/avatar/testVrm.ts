// Test helpers: build tiny GLB/VRM files carrying only license metadata.

/** Minimal GLB container around a JSON chunk — all readVrmLicense looks at. */
export function glb(json: unknown): Uint8Array {
  const body = new TextEncoder().encode(JSON.stringify(json))
  const padded = new Uint8Array(Math.ceil(body.length / 4) * 4).fill(0x20)
  padded.set(body)
  const out = new Uint8Array(20 + padded.length)
  const view = new DataView(out.buffer)
  view.setUint32(0, 0x46546c67, true)
  view.setUint32(4, 2, true)
  view.setUint32(8, out.length, true)
  view.setUint32(12, padded.length, true)
  view.setUint32(16, 0x4e4f534a, true)
  out.set(padded, 20)
  return out
}

export const vrm1 = (meta: Record<string, unknown>) => glb({ extensions: { VRMC_vrm: { meta } } })
export const vrm0 = (meta: Record<string, unknown>) => glb({ extensions: { VRM: { meta } } })
