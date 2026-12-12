const { sin, cos, PI } = Math
export function draw({ ctx: c, w, h, time: t, x, y, list, index, record }) {
  const R = Math.min(w * 0.39, h * 0.38),
    u = w * (w < 680 ? 0.5 : 0.63),
    v = h * 0.5
  const roots = Array.from(new Set(list.flatMap((p) => p.categories)))
  c.translate(u, v)
  const nodes = []
  function grow(px, py, angle, r, depth, seed) {
    const a = angle + 0.16 * sin(seed * 43 + index) + 0.1 * sin(t * 0.5 + seed + y * 2)
    const ex = px + r * cos(a),
      ey = py + r * sin(a)
    c.lineWidth = Math.max(0.6, depth * depth * R * 0.00044)
    c.globalAlpha = 0.5 + depth * 0.065
    c.beginPath()
    c.moveTo(px, py)
    c.quadraticCurveTo(px + 0.55 * r * cos(angle), py + 0.55 * r * sin(angle), ex, ey)
    c.stroke()
    if (depth > 0) {
      grow(ex, ey, a + 0.18 + 0.35 * cos(seed), r * 0.793, depth - 1, seed * 1.77)
      grow(ex, ey, a - 0.52 + 0.21 * sin(seed), r * 0.72, depth - 1, seed * 1.22)
    } else nodes.push({ x: ex, y: ey })
  }
  c.strokeStyle = '#fdffe3'
  const count = Math.min(25, Math.max(9, roots.length))
  for (let i = 0; i < count; i++)
    grow(0, 0, (i * PI * 2) / count + 0.6 * x, R * (0.18 + 0.053 * sin(i * 44 + index)), 7, i + 1)
  let best,
    dist = Infinity
  list.forEach((p, i) => {
    const z = nodes[Math.floor((i / list.length) * nodes.length)],
      d = Math.hypot(z.x + u - x * w, z.y + v - y * h)
    if (d < dist) {
      dist = d
      best = { ...z, p }
    }
    c.globalAlpha = 1
    c.fillStyle = '#faff54'
    c.beginPath()
    c.arc(z.x, z.y, 3.2, 0, PI * 2)
    c.fill()
  })
  c.beginPath()
  c.arc(best.x, best.y, 12, 0, PI * 2)
  c.stroke()
  c.fillStyle = 'white'
  c.textAlign = 'center'
  c.font = 'bold 15px D'
  c.fillText(best.p.tags[0] || best.p.group, best.x, best.y - 18)
  record(best.p)
}
