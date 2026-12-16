import { getBytes } from 'ethers'

export function normalizeRuntimeCode(artifact, code) {
  const normalized = getBytes(code).slice()
  for (const locations of Object.values(artifact.immutableReferences ?? {})) {
    for (const { start, length } of locations) normalized.fill(0, start, start + length)
  }
  return normalized
}

export function matchesRuntimeTemplate(artifact, deployedCode) {
  const expected = normalizeRuntimeCode(artifact, artifact.deployedBytecode)
  const actual = normalizeRuntimeCode(artifact, deployedCode)
  return expected.length === actual.length && expected.every((byte, index) => byte === actual[index])
}
