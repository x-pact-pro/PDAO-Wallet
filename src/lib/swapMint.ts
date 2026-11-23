import { PublicKey } from '@solana/web3.js'

export const CLASSIC_TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
export const TOKEN_2022_PROGRAM = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'
export type SwapTokenProgram = typeof CLASSIC_TOKEN_PROGRAM | typeof TOKEN_2022_PROGRAM

function invalid(): never {
  throw new Error('Unsupported Token-2022 mint extensions or mutable token metadata.')
}

// TokenMetadata is Borsh encoded. Validate every length before advancing and
// consume the entire value, including any additional metadata key/value pairs.
function checkMetadata(data: Uint8Array, mint: PublicKey) {
  if (data.length < 80 || data.subarray(0, 32).some(Boolean) || !new PublicKey(data.subarray(32, 64)).equals(mint)) invalid()
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let offset = 64
  function size() {
    if (offset + 4 > data.length) invalid()
    const length = view.getUint32(offset, true)
    offset += 4
    return length
  }
  function text() {
    const length = size()
    const end = offset + length
    if (end > data.length) invalid()
    decoder.decode(data.subarray(offset, end))
    offset = end
  }
  text() // name
  text() // symbol
  text() // URI
  const pairs = size()
  if (pairs > (data.length - offset) / 8) invalid()
  for (let i = 0; i < pairs; i++) {
    text()
    text()
  }
  if (offset !== data.length) invalid()
}

export function decodeSwapMint(mint: PublicKey, program: string, data: Uint8Array): { program: SwapTokenProgram; decimals: number } {
  if ((program !== CLASSIC_TOKEN_PROGRAM && program !== TOKEN_2022_PROGRAM) ||
      data.length < 82 || (program === CLASSIC_TOKEN_PROGRAM && data.length !== 82))
    throw new Error('This address is not a classic SPL token mint or a supported Token-2022 mint.')
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  if (view.getUint32(0, true) > 1 || data[45] !== 1 || view.getUint32(46, true) > 1)
    throw new Error('The Solana token mint is uninitialized or has invalid mint data.')
  if (program === TOKEN_2022_PROGRAM && data.length > 82) {
    if (data.length < 166 || data.length === 355 || data[165] !== 1 || data.subarray(82, 165).some(Boolean)) invalid()
    let pointer = false, metadata = false
    for (let offset = 166; offset < data.length;) {
      if (offset + 4 > data.length) invalid()
      const type = view.getUint16(offset, true), length = view.getUint16(offset + 2, true)
      const start = offset + 4
      offset = start + length
      if (offset > data.length) invalid()
      const extension = data.subarray(start, offset)
      if (type === 18 && !pointer) {
        if (length !== 64 || extension.subarray(0, 32).some(Boolean) || !new PublicKey(extension.subarray(32)).equals(mint)) invalid()
        pointer = true
      } else if (type === 19 && !metadata) {
        checkMetadata(extension, mint)
        metadata = true
      } else invalid()
    }
    if (pointer !== metadata) invalid()
  }
  return { program, decimals: data[44] }
}
