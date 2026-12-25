/** PDAO's Christmas swap offer runs through Dec 31, 2026 in Cairo time. */
export const PDAO_SWAP_OFFER_START_AT = Date.parse('2026-12-24T22:00:00.000Z')
export const PDAO_SWAP_OFFER_END_AT = Date.parse('2026-12-31T22:00:00.000Z')
export const PDAO_SWAP_OFFER_ENDS_AT = '2026-12-31T22:00:00.000Z'

export const PDAO_JUPITER_STANDARD_FEE_BPS = 50
export const PDAO_LIFI_STANDARD_FEE_BPS = 25

export function isPdaoChristmasSwapOfferActive(now = Date.now()) {
  return Number.isFinite(now) && now >= PDAO_SWAP_OFFER_START_AT && now < PDAO_SWAP_OFFER_END_AT
}

export function pdaoJupiterSpotFeeBpsAt(now = Date.now()) {
  return isPdaoChristmasSwapOfferActive(now) ? 0 : PDAO_JUPITER_STANDARD_FEE_BPS
}

export function pdaoLifiSpotFeeBpsAt(now: number, sameNetworkSwap: boolean) {
  return sameNetworkSwap && isPdaoChristmasSwapOfferActive(now) ? 0 : PDAO_LIFI_STANDARD_FEE_BPS
}
