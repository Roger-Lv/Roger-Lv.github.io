// Equal horizontal intervals denote consecutive posts, not equal elapsed time.
// A note's displacement is bounded by its lane. Only draw edges to shared tags.
export function score(ctx, w, h, plots, articles, selected, key, colors, ink) {
  const small = w < 550
  const left = small ? 15 : 24,
    right = w - left
  const rows = plots.length,
    dy = (h - 44) / rows
  const point = new Map(),
    ordered = [...articles].reverse()
  const axis = (i) => left + ((right - left) * (i + 0.5)) / ordered.length
  ctx.save()
  ctx.font = '12px DM,sans-serif'
  ctx.fillStyle = ink
  ctx.textAlign = 'left'
  ctx.fillText(ordered[0].date, left, h - 14)
  ctx.textAlign = 'right'
  ctx.fillText(ordered.at(-1).date, right, h - 14)
  for (const [row, plot] of plots.entries()) {
    const y = dy * (row + 0.68),
      color = colors[plot.color],
      amplitude = Math.min(dy * 0.29, 62)
    const envelope = new Float32Array(161)
    let j = 0
    for (const [index, node] of ordered.entries()) {
      if (node.group !== plot.name) continue
      const x = axis(index)
      const bin = (160 * (x - left)) / (right - left)
      for (let k = Math.max(0, Math.floor(bin - 12)); k <= Math.min(160, bin + 12); k++)
        envelope[k] += Math.exp(-((k - bin) ** 2) / 28)
      point.set(node, { x, y: y + amplitude * 0.85 * Math.sin(++j * 2.39), node })
    }
    ctx.fillStyle = color
    ctx.textAlign = 'left'
    ctx.font = '500 ' + (small ? 12 : 14) + 'px DM,sans-serif'
    ctx.fillText(plot.name, left, row * dy + 20)
    ctx.textAlign = 'right'
    ctx.fillText(plot.total.length, right, row * dy + 20)
    ctx.strokeStyle = color
    ctx.lineWidth = 0.78
    ctx.globalAlpha = 0.17
    for (let n = -8; n <= 8; n++) {
      ctx.beginPath()
      for (let i = 0; i <= 160; i++) {
        const strength = Math.min(1, Math.sqrt(envelope[i]) * 0.48)
        ctx.lineTo(
          left + ((right - left) * i) / 160,
          y + ((amplitude * n) / 8) * (0.09 + strength) * Math.cos(i * 0.092 + row + n * 0.055),
        )
      }
      ctx.stroke()
    }
    ctx.globalAlpha = 1
  }
  const center = point.get(selected)
  const neighbours = new Set(selected.related.filter((n) => !key || n.tags.includes(key)))
  if (center) {
    ctx.lineWidth = 1.1
    ctx.globalAlpha = neighbours.size > 50 ? 0.34 : 0.67
    ctx.strokeStyle = colors[selected.color]
    for (const p of neighbours) {
      const z = point.get(p)
      if (!z) continue
      const bend = Math.min(85, Math.abs(z.x - center.x) * 0.22)
      ctx.beginPath()
      ctx.moveTo(center.x, center.y)
      ctx.bezierCurveTo(center.x, center.y - bend, z.x, z.y - bend, z.x, z.y)
      ctx.stroke()
    }
  }
  for (const [node, p] of point) {
    const hot = node === selected || neighbours.has(node)
    ctx.fillStyle = colors[node.color]
    ctx.globalAlpha = hot ? 1 : key ? 0.16 : 0.67
    ctx.beginPath()
    ctx.arc(p.x, p.y, hot ? 4 : small ? 1.75 : 2.65, 0, Math.PI * 2)
    ctx.fill()
  }
  if (center) {
    ctx.globalAlpha = 1
    ctx.strokeStyle = ink
    ctx.beginPath()
    ctx.arc(center.x, center.y, 8, 0, Math.PI * 2)
    ctx.stroke()
  }
  ctx.restore()
  return [...point.values()]
}
