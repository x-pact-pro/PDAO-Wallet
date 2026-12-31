'use strict'

// Keep in sync with src/lib/pdaoSwapFeePolicy.ts. The offer ends at midnight
// on Jan 1 in Cairo (22:00 UTC on Dec 31); fees return to normal at that instant.
const PDAO_SWAP_OFFER_START_AT = Date.parse('2026-12-24T22:00:00.000Z')
const PDAO_SWAP_OFFER_END_AT = Date.parse('2026-12-31T22:00:00.000Z')
const PDAO_SWAP_OFFER_ENDS_AT = '2026-12-31T22:00:00.000Z'
const PDAO_JUPITER_STANDARD_FEE_BPS = 50
const PDAO_LIFI_STANDARD_FEE_BPS = 25

function isPdaoChristmasSwapOfferActive(now) {
  return Number.isFinite(now) && now >= PDAO_SWAP_OFFER_START_AT && now < PDAO_SWAP_OFFER_END_AT
}

function pdaoLifiSpotFeeBpsAt(now, sameNetworkSwap) {
  return sameNetworkSwap && isPdaoChristmasSwapOfferActive(now)
    ? 0
    : PDAO_LIFI_STANDARD_FEE_BPS
}

module.exports = {
  PDAO_LIFI_STANDARD_FEE_BPS,
  PDAO_JUPITER_STANDARD_FEE_BPS,
  PDAO_SWAP_OFFER_ENDS_AT,
  isPdaoChristmasSwapOfferActive,
  pdaoLifiSpotFeeBpsAt,
}
