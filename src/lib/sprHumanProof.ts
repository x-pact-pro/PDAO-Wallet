import { bn254 } from '@noble/curves/bn254.js'
import { expectedProvingKey, parseCheckedProof, bytesToBigInt } from '@heliuslabs/spr/internal'
import type { Proof } from '@heliuslabs/spr/client'

// Helius privacy-rings, abed9d6350f4524ad7486e94427a3025878b0633.
// program-libs/interface/src/verifying_keys/transfer_confidential_1_2.rs
// Big-endian Rust VK coordinates. G2 encodes c1 before c0.
const vk = {
  alpha: '2d4d9aa7e302d9df41749d5507949d05dbea33fbb16c643b22f599a2be6df2e214bedd503c37ceb061d8ec60209fe345ce89830a19230301f076caff004d1926',
  beta: '0967032fcbf776d1afc985f88877f182d38480a653f2decaa9794cbc3bf3060c0e187847ad4c798374d0d6732bf501847dd68bc0e071241e0213bc7fc13db7ab304cfbd1e08a704a99f5e847d93f8c3caafddec46b7a0d379da69a4d112346a71739c1b1a457a8c7313123d24d2f9192f896b7c63eea05a9d57f06547ad0cec8',
  gamma: '198e9393920d483a7260bfb731fb5d25f1aa493335a9e71297e485b7aef312c21800deef121f1e76426a00665e5c4479674322d4f75edadd46debd5cd992f6ed090689d0585ff075ec9e99ad690c3395bc4b313370b38ef355acdadcd122975b12c85ea5db8c6deb4aab71808dcb408fe3d1e7690c43d37b4ce6cc0166fa7daa',
  delta: '194c6bc18030618388fe0f60c5e1b557da056c4ecf3a0d8b295cdd94154d1b341b420c49f78398ac7bcb8e2f0b9b50c7a81e299178bb6be71f6fa537e0bb3035271c65a5186c711c0967366c27f436466f7ca92195b6b65283b097e438b1f62604e0540b963e2b92c2204ec026ce8e4c41873f7ed4ea7aa93b2ebeff9ea9a06d',
  ic0: '0e1a3cc5368025a7f3abb2560563175cdf0c18a7f7a3d498375852f63aa6a532081f0677487bec2a13766e3f2d5765503a03f3baba75a7ecdbd46f05904c831f',
  ic1: '0d2100e83537d75673732996a7bb46110de5a842983991eadd1a86af5d3b6b9913a35219dba614afce55593c7e7150a110d9360051f1bf98d1444ba61d2baefa',
} as const

function fromHex(hex: string) { return Uint8Array.from(hex.match(/../g)!, byte => parseInt(byte, 16)) }
function g1(b: Uint8Array) {
  const point = bn254.G1.Point.fromAffine({ x: bytesToBigInt(b.slice(0, 32)), y: bytesToBigInt(b.slice(32)) })
  point.assertValidity()
  return point
}
function g2(b: Uint8Array) {
  const fp2 = (i: number) => ({ c1: bytesToBigInt(b.slice(i, i + 32)), c0: bytesToBigInt(b.slice(i + 32, i + 64)) })
  const point = bn254.G2.Point.fromAffine({ x: fp2(0), y: fp2(64) })
  point.assertValidity()
  return point
}

export function verifyLocalHumanProof(result: unknown, publicInput: bigint): Proof {
  const proof = parseCheckedProof(result, expectedProvingKey({ circuit: 'transfer-confidential', nInputs: 1, nOutputs: 2 }))
  if (publicInput <= 0n || publicInput >= bn254.fields.Fr.ORDER || proof.commitment || proof.commitmentPok) throw new Error('Invalid transfer proof.')
  const linear = g1(fromHex(vk.ic0)).add(g1(fromHex(vk.ic1)).multiply(publicInput))
  // The pinned SDK's parseCheckedProof already negates A for the on-chain verifier.
  const resultFp = bn254.pairingBatch([{ g1: g1(proof.a), g2: g2(proof.b) },
    { g1: g1(fromHex(vk.alpha)), g2: g2(fromHex(vk.beta)) }, { g1: linear, g2: g2(fromHex(vk.gamma)) },
    { g1: g1(proof.c), g2: g2(fromHex(vk.delta)) }])
  if (!bn254.fields.Fp12.eql(resultFp, bn254.fields.Fp12.ONE)) throw new Error('The confidential proof did not verify for this transfer.')
  return proof
}
