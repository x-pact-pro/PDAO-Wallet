import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'

const { researchSources } = createRequire(import.meta.url)('./research.cjs')
const response = (body: string, type: string) => new Response(body, { headers: { 'Content-Type': type } })

describe('Public research sources', () => {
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
