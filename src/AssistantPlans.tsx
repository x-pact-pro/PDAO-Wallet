import './AssistantPlans.css'

const planOptions = [
  { model: 'individual_prepaid', label: 'Individual prepaid', description: 'Pay upfront for an allowance for one feature.' },
  { model: 'bundled_prepaid', label: 'Bundled prepaid', description: 'Pay upfront for a package that covers multiple features.' },
  { model: 'pay_as_you_go', label: 'Pay as you go', description: 'Pay for what you use.' },
  { model: 'trial', label: 'Trial quota', description: 'Try a limited allowance where available.' },
] as const

export type AssistantPlanModel = typeof planOptions[number]['model']

export type AssistantPlansProps = {
  /** Current allowances for the signed-in account, formatted by the verified entitlements adapter. */
  allowances?: readonly { label: string; remainingLabel: string }[]
  /** Offers and display prices from a verified, published catalog or deployment configuration. */
  publishedOffers?: readonly {
    id: string
    model: AssistantPlanModel
    label: string
    priceLabel?: string
    checkoutUrl?: string
  }[]
  /** Exact HTTPS origins approved by deployment configuration, independent of offer data. */
  checkoutOrigins?: readonly string[]
}

function approvedCheckoutUrl(value: string | undefined, allowedOrigins: readonly string[]) {
  if (!value || !allowedOrigins.length) return

  try {
    const url = new URL(value)
    if (url.protocol === 'https:' && !url.username && !url.password && allowedOrigins.includes(url.origin)) {
      return url.href
    }
  } catch {
    return
  }
}

export default function AssistantPlans({
  allowances = [],
  publishedOffers = [],
  checkoutOrigins = [],
}: AssistantPlansProps) {
  return <details className="assistant-plans">
    <summary>Plans and usage</summary>
    <div className="assistant-plans-content">
      {allowances.length > 0 && <dl className="assistant-plans-allowances" aria-label="Your allowances">
        {allowances.map(({ label, remainingLabel }, index) => <div key={index}>
          <dt dir="auto">{label}</dt><dd dir="auto">{remainingLabel}</dd>
        </div>)}
      </dl>}
      <p>Availability varies by plan.</p>
      <dl className="assistant-plans-options">
        {planOptions.map(({ model, label, description }) => {
          const offers = publishedOffers.filter(offer => offer.model === model)
          return <div key={model}>
            <dt>{label}</dt>
            <dd>
              {description}
              {offers.length > 0 && <ul className="assistant-plans-offers">
                {offers.map(offer => {
                  const checkoutUrl = approvedCheckoutUrl(offer.checkoutUrl, checkoutOrigins)
                  return <li key={offer.id}>
                    <div dir="auto"><strong>{offer.label}</strong>{offer.priceLabel?.trim() && <span>{offer.priceLabel}</span>}</div>
                    {checkoutUrl && <a href={checkoutUrl} target="_blank" rel="noopener noreferrer"
                      aria-label={`Open checkout for ${offer.label}`}>Open checkout</a>}
                  </li>
                })}
              </ul>}
            </dd>
          </div>
        })}
      </dl>
    </div>
  </details>
}
