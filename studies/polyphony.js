// A family of space curves, one phase offset per entry. View along the z axis.
const { sin, cos, PI } = Math
export function draw({ ctx: c, w, h, x, y, time: t, dx, dy, posts, groups, phase }) {
  const size = Math.min(w, h * 1.52)
  c.translate(w * 0.525, h * 0.493)
  c.scale(size, size)
  c.globalCompositeOperation = 'lighter'
  const angle = dx * 3.2 + (x - 0.5) * 0.68 + sin(t * 0.14) * 0.23,
    turn = 0.52 + dy + (y - 0.5) * 0.6
  const tones = ['#ff4425', '#ff8341', '#ffbc7e', '#567bff', '#4066ff', '#dc99ff']
  let i = 0
  for (const p of posts) {
    const k = groups.indexOf(p.group),
      u = i++ / posts.length - 0.5,
      offset = u * 1.5 + 0.32 * sin(t * 0.2 + u * 3) + phase * 0.52
    const f = (k / 6) * 2 * PI
    c.beginPath()
    for (let j = 0; j <= 150; j++) {
      const a = (PI * 2 * j) / 150,
        q = 0.255 + 0.099 * cos(3 * a + offset) + 0.072 * u
      const b = 2 * a + 0.15 * sin(4 * a + f) + offset * 0.21
      const X = q * cos(b),
        Y = q * sin(b),
        Z = 0.139 * sin(3 * a + offset) + 0.13 * u
      const rx = X * cos(angle) - Z * sin(angle),
        rz = X * sin(angle) + Z * cos(angle)
      const ry = Y * cos(turn) + rz * sin(turn)
      c.lineTo(rx * 1.22, ry * 0.8 - rx * 0.24)
    }
    c.strokeStyle = tones[k]
    c.globalAlpha = 0.115 + 0.26 * Math.exp(-(((phase - k) * 1.5) ** 2))
    c.lineWidth = (0.42 + 0.22 * sin(i * 2.4)) / size
    c.stroke()
  }
}
