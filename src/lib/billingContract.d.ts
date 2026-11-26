/** Read-only v1 contract. Simulation data MUST NOT be served as a published offer. */
export type BillingOffer = {
  id: string
  version: string
  model: 'bundle_prepaid' | 'individual_prepaid' | 'pay_per_use' | 'free_trial'
  label: string
  price: { asset: 'USDC'; decimals: 6; amountBaseUnits: string }
  periodSeconds: number
  features: Array<{
    feature: string
    units: number
    resetSeconds: number | null
    unitPriceBaseUnits: string
  }>
  /** Included billing consumption cap. Never wallet funds or trading authority. */
  allowanceBaseUnits: string
}
export type BillingAccess = {
  grantId: string
  offerId: string
  offerVersion: string
  status: 'simulated_active' | 'expired' | 'exhausted'
  startsAt: string
  expiresAt: string
  remainingUnits: Record<string, { units: number; resetsAt: string | null }>
  remainingAllowanceBaseUnits: string
  mode: 'simulation'
  paidAccess: false
}
export type BillingStatus = {
  schemaVersion: 1
  mode: 'unconfigured' | 'simulation'
  commercialStatus: 'not_configured' | 'simulation_only'
  paidAccess: false
  offers: BillingOffer[]
  access: BillingAccess[]
  asOf: string
}
