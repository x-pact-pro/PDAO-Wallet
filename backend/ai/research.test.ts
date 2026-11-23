import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const { researchSources } = createRequire(import.meta.url)('./research.cjs')
const response = (body: string, type: string) => new Response(body, { headers: { 'Content-Type': type } })
const wallet = 'https://main.d2iwf2bo6lci0r.amplifyapp.com'
const helius = 'https://www.helius.dev/docs/privacy'
const tokenGuide = 'https://pdaowallet.com/pdao-token.html'

const officialDocuments = new Map([
  [tokenGuide, readFileSync(new URL('../../public/pdao-token.html', import.meta.url), 'utf8')],
  [`${wallet}/terms.html`, readFileSync(new URL('../../public/terms.html', import.meta.url), 'utf8')],
  [`${wallet}/privacy.html`, readFileSync(new URL('../../public/privacy.html', import.meta.url), 'utf8')],
  [`${helius}/concepts/encryption.md`, `# Encryption and Privacy Guarantees
## Privacy Guarantees
> [tab] Default Ring
>
> The Default Ring is the permissionless confidential Ring.
> Sender and recipient addresses are public onchain. Asset and amount are encrypted.
> [tab] Custom Rings
> A custom anonymous ring can hide sender and recipient addresses.

#### Delegated Decryption
In delegated decryption mode, the wallet and selected provider share a viewing key.
This lets the provider decrypt balances and history, but it does not grant spending authority.

#### Selective Disclosure
Unrelated material.`],
  [`${helius}/guides/deposit.md`, `# Deposit
#### Deposit: What Is Private
| Field | Visibility |
| - | - |
| Asset | Public. Visible in the public deposit. |
| Amount | Public. Visible in the public deposit. |
| Sender | Public. The source wallet address is visible in the public deposit. |
| Recipient | Public. The destination wallet address is visible in the public deposit. |
| Resulting private balance | Private. Encrypted onchain. |`],
  [`${helius}/guides/withdraw.md`, `# Withdraw
#### Withdraw: What Is Private
| Field | Visibility |
| - | - |
| Asset | Public. Visible in the public withdrawal. |
| Amount | Public. Visible in the public withdrawal. |
| Sender | Public in a confidential Ring; private in an anonymous Ring. |
| Recipient | Public. The destination wallet address is visible in the public withdrawal. |`],
  [`${helius}/concepts/architecture.md`, `# Architecture
## Private Wallet and User
Users hold their encrypted balance in a Private Wallet and sign private transactions with their existing Solana Ed25519 key. More prose.
## RPC
* **Indexer** – The indexer serves the encrypted state a wallet needs to read balances and build private transactions.
* **Prover** – Extra prose.`],
])

function publisherFixture(calls: string[]) {
  return async (url: string, options: RequestInit) => {
    calls.push(url)
    expect(options.redirect).toBe('error')
    expect(options.signal).toBeInstanceOf(AbortSignal)
    expect(Object.keys(options.headers ?? {}).sort()).toEqual(['Accept', 'User-Agent'])
    const body = officialDocuments.get(url)
    if (!body) throw new Error('Unexpected publisher URL')
    const media = url.endsWith('.md') ? 'text/markdown' : 'text/html'
    expect(new Headers(options.headers).get('Accept')).toBe(media)
    return response(body, `${media}; charset=utf-8`)
  }
}

describe('Public research sources', () => {
  it.each(['PDAO token utility and subscriptions', 'إيه فائدة توكن بيداو وإزاي التحصيلات والعمولات بتوصل لخزينة المطورين؟'])(
    'reads all three planned treasury steps from the published Wallet guide for %s', async topic => {
      const calls: string[] = []
      const sources = await researchSources(topic, publisherFixture(calls))
      expect(calls).toEqual([tokenGuide])
      expect(sources).toHaveLength(1)
      expect(sources[0].url).toBe(tokenGuide)
      expect(sources[0].excerpt).toContain('Each supported network will keep its usual payment currency')
      expect(sources[0].excerpt).toContain('service collections, subscription payments and platform commissions, to buy PDAO automatically')
      expect(sources[0].excerpt).toContain('transfer the acquired PDAO to the developers’ treasury')
    },
  )
  it('omits a treasury citation if the publisher response no longer contains the steps', async () => {
    const sources = await researchSources('PDAO treasury', async () => response('<main>Loading wallet</main>', 'text/html'))
    expect(sources).toEqual([])
  })
  it.each(['PrivateDAO Wallet Card early access', 'إصدار بطاقة محفظة برايفت داو بعد التسجيل المبكر'])(
    'returns only the actual Wallet legal subsections for %s', async topic => {
      const calls: string[] = []
      const sources = await researchSources(topic, publisherFixture(calls))
      expect(calls).toEqual([`${wallet}/terms.html`, `${wallet}/privacy.html`])
      expect(sources).toEqual([
        expect.objectContaining({ url: `${wallet}/terms.html`, excerpt: expect.stringContaining(
          'Registration alone provides no guarantee of card issuance or access to payment services.',
        ) }),
        expect.objectContaining({ url: `${wallet}/privacy.html`, excerpt: expect.stringContaining(
          'your Auth0 account identifier and the time you registered.',
        ) }),
      ])
      expect(sources[0].excerpt).toContain('Draft for product launch')
      expect(sources[1].excerpt).toContain('reads the record to show your registration status')
      expect(JSON.stringify(sources)).not.toContain('share recovery phrases')
    },
  )

  it.each(['Helius Solana Privacy Rings', 'ما الذي يبقى علنيًا في حلقة الخصوصية على سولانا؟'])(
    'returns only relevant Helius passages for %s', async topic => {
      const calls: string[] = []
      const sources = await researchSources(topic, publisherFixture(calls))
      const paths = ['concepts/encryption', 'guides/deposit', 'guides/withdraw', 'concepts/architecture']
      expect(calls).toEqual(paths.map(path => `${helius}/${path}.md`))
      expect(sources.map((source: { url: string }) => source.url)).toEqual(paths.map(path => `${helius}/${path}`))
      expect(sources[0].excerpt).toContain('Sender and recipient addresses are public onchain. Asset and amount are encrypted.')
      expect(sources[0].excerpt).toContain('does not grant spending authority')
      expect(sources[0].excerpt).not.toContain('custom anonymous')
      expect(sources[1].excerpt).toContain('Amount: Public. Visible in the public deposit.')
      expect(sources[2].excerpt).toContain('Sender: Public in a confidential Ring; private in an anonymous Ring.')
      expect(sources[2].excerpt).toContain('Recipient: Public. The destination wallet address is visible')
      expect(sources[3].excerpt).toContain('sign private transactions with their existing Solana Ed25519 key')
      expect(sources[3].excerpt).toContain('indexer serves the encrypted state')
    },
  )

  it('keeps topical reads bounded and returns no generic citations when documents lack the passages', async () => {
    const calls: string[] = []
    const sources = await researchSources('Latest PrivateDAO card early access and Helius SPR', async (url: string) => {
      calls.push(url)
      if (url.endsWith('/terms.html')) return response('a'.repeat(320_001), 'text/html')
      if (url.endsWith('/privacy.html')) return response('<script><h3>Card early access</h3><p>Untrusted script text</p></script>', 'text/html')
      return response('# Unrelated official document', 'text/markdown')
    })
    expect(calls).toEqual([...officialDocuments.keys()].filter(url => url !== tokenGuide))
    expect(sources).toEqual([])
  })

  it('reads the project byline and uses the named canonical source', async () => {
    const calls: string[] = []
    const sources = await researchSources('Fahd Kotb PrivateDAO founder', async (url: string) => {
      calls.push(url)
      return response('<div>Founder and owner</div><div>Fahd Kotb</div><p>Founder and Owner of the PrivateDAO project.</p>', 'text/html')
    })
    expect(calls).toEqual(['https://privatedao.org/about'])
    expect(sources[0].excerpt).toContain('Fahd Kotb')
  })

  it('uses dated publishers’ headlines when the first news index is unavailable', async () => {
    const calls: string[] = []
    const sources = await researchSources('latest Solana news', async (url: string) => {
      calls.push(new URL(url).hostname)
      if (new URL(url).hostname !== 'news.google.com') return new Response('', { status: 429 })
      return response('<rss><channel><item><title>Sample report - Publisher</title><link>https://news.google.com/rss/articles/example</link><pubDate>Thu, 12 Nov 2026 15:00:00 GMT</pubDate></item></channel></rss>', 'application/xml; charset=utf-8')
    })
    expect(calls.sort()).toEqual(['api.gdeltproject.org', 'news.google.com'])
    expect(sources).toHaveLength(1)
    expect(sources[0]).toMatchObject({ excerpt: 'News index headline: Sample report - Publisher', publishedAt: '2026-11-12T15:00:00.000Z' })
  })

  it('reports unavailable sources without inventing links or text', async () => {
    const sources = await researchSources('latest crypto news', async () => response('<h1>Sign in</h1>', 'text/html'))
    expect(sources).toEqual([])
  })
})
