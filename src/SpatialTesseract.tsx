import type { PointerEvent } from 'react'

type Point = { x: number; y: number; depth: number; layer: number }

function projectTesseract(): { points: Point[]; edges: Array<[number, number, number]> } {
  const points = Array.from({ length: 16 }, (_, index) => {
    const x = index & 1 ? 1 : -1
    const y = index & 2 ? 1 : -1
    const z = index & 4 ? 1 : -1
    const w = index & 8 ? 1 : -1
    const xw = x * Math.cos(.48) - w * Math.sin(.48)
    const ww = x * Math.sin(.48) + w * Math.cos(.48)
    const yz = y * Math.cos(.34) - z * Math.sin(.34)
    const zz = y * Math.sin(.34) + z * Math.cos(.34)
    const xy = xw * Math.cos(.2) - yz * Math.sin(.2)
    const yy = xw * Math.sin(.2) + yz * Math.cos(.2)
    const d4 = 2.8 / (2.8 - ww)
    const x3 = xy * d4
    const y3 = yy * d4
    const z3 = zz * d4
    const d3 = 3.2 / (3.2 - z3)
    return {
      x: 110 + x3 * d3 * 33,
      y: 110 + y3 * d3 * 33,
      depth: z3 + ww,
      layer: w > 0 ? 1 : 0,
    }
  })
  const edges: Array<[number, number, number]> = []
  for (let from = 0; from < points.length; from += 1) {
    for (let to = from + 1; to < points.length; to += 1) {
      const difference = from ^ to
      if ((difference & (difference - 1)) === 0) {
        const layer = difference === 8 ? 1 : ((from & 8) ? 1 : 0)
        edges.push([from, to, layer])
      }
    }
  }
  return { points, edges }
}

const geometry = projectTesseract()

function tilt(event: PointerEvent<HTMLDivElement>) {
  if (event.pointerType !== 'mouse') return
  const bounds = event.currentTarget.getBoundingClientRect()
  const x = (event.clientX - bounds.left) / bounds.width
  const y = (event.clientY - bounds.top) / bounds.height
  event.currentTarget.style.setProperty('--pointer-x', `${Math.round(x * 100)}%`)
  event.currentTarget.style.setProperty('--pointer-y', `${Math.round(y * 100)}%`)
  event.currentTarget.style.setProperty('--tilt-x', `${((.5 - y) * 5).toFixed(2)}deg`)
  event.currentTarget.style.setProperty('--tilt-y', `${((x - .5) * 7).toFixed(2)}deg`)
}

function resetTilt(event: PointerEvent<HTMLDivElement>) {
  event.currentTarget.style.setProperty('--pointer-x', '50%')
  event.currentTarget.style.setProperty('--pointer-y', '50%')
  event.currentTarget.style.setProperty('--tilt-x', '0deg')
  event.currentTarget.style.setProperty('--tilt-y', '0deg')
}

export function SpatialTesseract() {
  return <div className="spatial-tesseract" onPointerMove={tilt} onPointerLeave={resetTilt}>
    <div className="spatial-tesseract-plane spatial-tesseract-plane-back" aria-hidden="true" />
    <svg className="spatial-tesseract-graphic" viewBox="0 0 220 220" role="img" aria-label="Four-dimensional tesseract projection">
      <defs>
        <filter id="tesseract-glow" x="-60%" y="-60%" width="220%" height="220%">
          <feGaussianBlur stdDeviation="2.6" result="blur" />
          <feMerge><feMergeNode in="blur" /><feMergeNode in="SourceGraphic" /></feMerge>
        </filter>
      </defs>
      <g filter="url(#tesseract-glow)">
        {geometry.edges.map(([from, to, layer]) => {
          const a = geometry.points[from]
          const b = geometry.points[to]
          return <line key={`${from}-${to}`} x1={a.x} y1={a.y} x2={b.x} y2={b.y}
            className={layer ? 'tesseract-edge tesseract-edge-crimson' : 'tesseract-edge tesseract-edge-cyan'} />
        })}
        {geometry.points.map((point, index) => <circle key={index} cx={point.x} cy={point.y}
          r={point.depth > 0 ? 3.1 : 2.2} className={point.layer ? 'tesseract-node tesseract-node-crimson' : 'tesseract-node tesseract-node-cyan'} />)}
      </g>
    </svg>
    <span className="spatial-tesseract-label" aria-hidden="true">SPATIAL CORE</span>
  </div>
}
