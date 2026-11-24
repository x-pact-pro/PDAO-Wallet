export type AskHistoryMessage = { role: 'user' | 'assistant'; content: string }

export const ASK_HISTORY_MAX_MESSAGES = 6
export const ASK_HISTORY_MAX_CONTENT_LENGTH = 700

export function appendDictation(draft: string, transcript: string, limit: number): string {
  const next = [draft.trimEnd(), transcript.trim()].filter(Boolean).join(' ')
  if (next.length > limit) throw new Error(`Your draft and dictation exceed ${limit} characters. Shorten the draft and try again.`)
  return next
}

/** Use the preferred browser or WebView language without sending its full language list. */
export function preferredResponseLanguage(locales: readonly string[] = navigator.languages?.length
  ? navigator.languages
  : [navigator.language]): string | undefined {
  for (const locale of locales) {
    try {
      const tag = new Intl.Locale(locale).baseName
      if (tag.length <= 63 && /^[a-z]{2,8}(?:-[a-z0-9]{1,8})*$/i.test(tag)) return tag
    } catch {
      // A malformed platform preference must not prevent the user from asking.
    }
  }
  return undefined
}

/** A number or emoji has no written language. Let the assistant interpret turns that contain words. */
export function typedLanguageFallback(question: string): string | undefined {
  return /\p{L}/u.test(question) ? undefined : preferredResponseLanguage()
}

/**
 * Build request context from the prior visible transcript, excluding the pending
 * question. Keep only the latest three completed turns; never mutate the UI's
 * transcript, so a failed request can be rolled back and retried unchanged.
 * The standalone Lambda enforces the same context limits independently.
 */
export function prepareAskHistory(messages: readonly unknown[]): AskHistoryMessage[] {
  const history: AskHistoryMessage[] = []
  let question: AskHistoryMessage | undefined

  for (const item of messages) {
    if (!item || typeof item !== 'object' || !('role' in item) ||
        !('content' in item) || typeof item.content !== 'string' ||
        (item.role !== 'user' && item.role !== 'assistant')) {
      question = undefined
      continue
    }
    // Avoid cutting a UTF-16 surrogate pair at the length boundary.
    const content = item.content.trim().slice(0, ASK_HISTORY_MAX_CONTENT_LENGTH)
      .replace(/[\uD800-\uDBFF]$/, '').trimEnd()
    if (!content) {
      question = undefined
      continue
    }
    if (item.role === 'user') {
      question = { role: 'user', content }
    } else if (question) {
      history.push(question, { role: 'assistant', content })
      question = undefined
      if (history.length > ASK_HISTORY_MAX_MESSAGES) history.splice(0, 2)
    }
  }
  return history
}

type CatalogService = {
  title?: string; name?: string; id?: string; description?: string; summary?: string
  category?: string; price?: number | string | null; currency?: string
}

function boundedText(value: unknown, limit: number) {
  return typeof value === 'string'
    ? value.trim().slice(0, limit).replace(/[\uD800-\uDBFF]$/, '').trimEnd()
    : undefined
}

/** Match the standalone Lambda's limits, including JSON escaping in its body cap. */
export function buildAskBody(message: string, messages: readonly unknown[], catalog: readonly CatalogService[], responseLanguage?: string, researchQuery?: string, options?: {
  interaction?: 'conversation'
  context?: 'bot_policy_review' | 'trade_quote_review'
}) {
  const history = prepareAskHistory(messages)
  const services = catalog.slice(0, 12).filter(service => service && typeof service === 'object').map(service => ({
    title: boundedText(service.title ?? service.name ?? service.id, 80) || 'Agent service',
    summary: boundedText(service.summary ?? service.description, 160),
    category: boundedText(service.category, 60),
    price: typeof service.price === 'number' && Number.isFinite(service.price)
      && service.price >= 0 && service.price <= 10_000 ? service.price : null,
    currency: boundedText(service.currency, 12) || 'USDC',
  }))
  const serialize = () => JSON.stringify({ message, history, services, responseLanguage,
    ...(researchQuery && { research: true, researchQuery }),
    ...options,
  })
  let body = serialize()
  while (body.length > 9_000 && (services.length || history.length)) {
    if (services.length) services.pop()
    else history.splice(0, 2)
    body = serialize()
  }
  return body
}
