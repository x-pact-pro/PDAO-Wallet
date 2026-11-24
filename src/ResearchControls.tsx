import { ExternalLink, Globe } from 'lucide-react'

export type ResearchSource = { title: string; url: string }
export function readResearchSources(raw: unknown): ResearchSource[] {
  if (!Array.isArray(raw)) return []
  return raw.slice(0, 6).flatMap(source => {
    if (!source || typeof source.title !== 'string' || typeof source.url !== 'string') return []
    try {
      const url = new URL(source.url)
      if (url.protocol !== 'https:' || url.username || url.password || !source.title.trim()) return []
      return [{ title: source.title.trim().slice(0, 180), url: url.href }]
    } catch { return [] }
  })
}

export function ResearchControls({ topic, onChange, disabled }: {
  topic: string | null; onChange: (value: string | null) => void; disabled: boolean
}) {
  return <div className="research-controls">
    <button type="button" aria-pressed={topic !== null} disabled={disabled}
      onClick={() => onChange(topic === null ? '' : null)}><Globe size={15} /> Search the web</button>
    {topic !== null && <label>Public search topic
      <input type="search" value={topic} dir="auto" maxLength={120} disabled={disabled}
        placeholder="e.g. PrivateDAO coordination thesis" onChange={event => onChange(event.target.value)} />
      <small>Only this topic goes to public search services.</small>
    </label>}
  </div>
}

export function SourceLinks({ sources }: { sources?: ResearchSource[] }) {
  if (!sources?.length) return null
  return <details className="research-sources"><summary>Sources ({sources.length})</summary>
    <ul>{sources.map(source => <li key={source.url}><a href={source.url} target="_blank" rel="noopener noreferrer">
      {source.title} <ExternalLink size={12} /></a></li>)}</ul>
  </details>
}
