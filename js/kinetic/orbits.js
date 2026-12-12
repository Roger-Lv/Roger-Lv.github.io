// Dates run clockwise, newest first. The six radii are categorical, not a distance metric.
export function orbits(ctx, w, h, plots, selected, tag, colors, ink, angle) {
  const tau = Math.PI * 2,
    small = w < 580
  const cx = w / 2,
    cy = h * (small ? 0.51 : 0.48)
  const tilt = small ? -0.43 : -0.33
  const R = Math.min(w * 0.454, h * 0.636)
  const stretch = small ? 0.82 : 0.52
  const positions = []
  const related = new Set(selected.related.filter((n) => !tag || n.tags.includes(tag)))
  ctx.save()
  function disk(x, y, r, c, fill = true) {
    ctx.beginPath()
    ctx.arc(x, y, r, 0, tau)
    if (fill) {
      ctx.fillStyle = c
      ctx.fill()
    } else {
      ctx.strokeStyle = c
      ctx.stroke()
    }
  }
  function ring(r, opacity, color) {
    ctx.globalAlpha = opacity
    ctx.strokeStyle = color
    ctx.beginPath()
    ctx.ellipse(cx, cy, r, r * stretch, tilt, 0, tau)
    ctx.stroke()
  }
  const glow = ctx.createRadialGradient(cx, cy, 0, cx, cy, R * 0.52)
  glow.addColorStop(0, colors[0] + '9a')
  glow.addColorStop(0.24, colors[0] + '27')
  glow.addColorStop(1, colors[0] + '00')
  disk(cx, cy, R * 0.52, glow)
  disk(cx, cy, Math.max(5, R * 0.028), colors[0])
  ctx.lineWidth = 0.8
  ring(R * 0.122, 0.55, colors[0])
  ring(R * 0.098, 0.85, colors[1])
  const project = (a, r) => {
    const dx = r * Math.cos(a),
      dy = r * stretch * Math.sin(a)
    return {
      x: cx + dx * Math.cos(tilt) - dy * Math.sin(tilt),
      y: cy + dy * Math.cos(tilt) + dx * Math.sin(tilt),
    }
  }
  for (let i = 0; i < 180; i++) {
    const p = project((tau * i) / 180, R * 1.045)
    const q = project((tau * i) / 180, R * (i % 5 ? 1.053 : 1.074))
    ctx.globalAlpha = 0.47
    ctx.strokeStyle = ink
    ctx.beginPath()
    ctx.moveTo(p.x, p.y)
    ctx.lineTo(q.x, q.y)
    ctx.stroke()
  }
  for (const [i, plot] of plots.entries()) {
    const r = R * (0.26 + (0.74 * (i + 1)) / plots.length),
      color = colors[plot.color]
    ring(r, 0.39, color)
    ring(r + 4, 0.12, color)
    for (const [j, node] of plot.members.entries()) {
      const a = angle + (tau * j) / plot.members.length
      const depth = (1 + Math.sin(a)) * 0.5
      positions.push({ ...project(a, r), node, depth })
    }
    const side = i < 3,
      yy = side ? 23 + i * 21 : h - 20 - (plots.length - 1 - i) * 21
    const xx = side ? 10 : w - 10
    ctx.textAlign = side ? 'left' : 'right'
    ctx.globalAlpha = 1
    ctx.font = (small ? '11px' : '13px') + ' Plex, monospace'
    ctx.fillStyle = color
    ctx.fillText(plot.name + '  /  ' + plot.members.length, xx, yy, w * 0.63)
  }
  const pin = positions.find((p) => p.node === selected)
  if (pin) {
    ctx.lineWidth = 0.85
    ctx.strokeStyle = colors[pin.node.color]
    ctx.globalAlpha = related.size > 22 ? 0.33 : 0.72
    for (const p of positions)
      if (related.has(p.node)) {
        ctx.beginPath()
        ctx.moveTo(pin.x, pin.y)
        ctx.quadraticCurveTo(
          cx * 0.56 + (pin.x + p.x) * 0.22,
          cy * 0.56 + (pin.y + p.y) * 0.22,
          p.x,
          p.y,
        )
        ctx.stroke()
      }
  }
  for (const { x, y, node, depth } of positions.sort((a, b) => a.depth - b.depth)) {
    const hot = node === selected || related.has(node),
      color = colors[node.color]
    ctx.globalAlpha = hot ? 1 : 0.37 + depth * 0.37
    const size = (small ? 1 : 1.35) + depth * (small ? 0.75 : 1.15)
    if (hot) disk(x, y, 3.3 * size, color + '24')
    disk(x, y, hot ? size * 1.6 : size, color)
  }
  if (pin) {
    ctx.globalAlpha = 1
    disk(pin.x, pin.y, 9, ink, false)
    disk(pin.x, pin.y, 3.3, ink)
  }
  ctx.restore()
  return positions
}
