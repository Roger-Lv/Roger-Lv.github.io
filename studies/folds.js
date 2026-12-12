const { sin, cos, PI } = Math
export function draw({ ctx: c, w, h, time: t, x, y, dx, phase, posts, groups }) {
  const narrow = w < 680,
    r = Math.min(w * (narrow ? 0.77 : 0.35), h * 0.63)
  c.translate(w * (narrow ? 0.5 : 0.65), h * (narrow ? 0.55 : 0.48))
  c.scale(r, r)
  const shadow = c.createRadialGradient(0, 0, 0, 0, 0, 0.66)
  shadow.addColorStop(0, '#39334275')
  shadow.addColorStop(1, '#39334200')
  c.save()
  c.translate(0, 0.475)
  c.scale(1.2, 0.18)
  c.fillStyle = shadow
  c.fillRect(-1, -1, 2, 2)
  c.restore()
  const inks = ['#ea4a22', '#fd8d51', '#c8bfff', '#9f92ff', '#3532a1', '#202033']
  const a = (x - 0.5) * 0.6 + sin(t * 0.35) * 0.08 + dx
  const project = (u, v, d) => [
    u * cos(a) - d * sin(a),
    v * 0.9 + (d * cos(a) + u * sin(a)) * (0.38 + 0.22 * y),
  ]
  const count = 84
  for (let i = 0; i < count; i++) {
    const p = i / (count - 1),
      group = 5 - Math.floor((i * 6) / count),
      d = p - 0.5
    const twist = p * 3.9 + t * 0.17 + dx * 3,
      lift = Math.exp(-(((group - phase) * 1.85) ** 2))
    const corner = (s, v) =>
      project(
        s * 0.335 * cos(twist) - v * 0.26 * sin(twist) + 0.06 * lift,
        v * 0.26 * cos(twist) + s * 0.335 * sin(twist) - lift * 0.17,
        d * 0.91 + 0.16 * lift,
      )
    const pts = [corner(-1, -1), corner(1, -1), corner(1, 1), corner(-1, 1)]
    c.beginPath()
    pts.forEach((p) => c.lineTo(...p))
    c.closePath()
    const g = c.createLinearGradient(...pts[0], ...pts[2])
    g.addColorStop(0, inks[group])
    g.addColorStop(0.82, inks[group])
    g.addColorStop(1, '#fff3f0')
    c.fillStyle = g
    c.fill()
    c.fillStyle = 'rgba(22,15,50,' + (i === count - 1 ? 0 : 0.25 + 0.21 * cos(twist)) + ')'
    c.fill()
    c.strokeStyle = '#fff9'
    c.lineWidth = 0.002
    c.stroke()
    if (i === count - 1) {
      c.save()
      c.translate(...pts[0])
      c.transform(...pts[1].map((v, j) => v - pts[0][j]), ...pts[3].map((v, j) => v - pts[0][j]), 0, 0)
      c.fillStyle = '#191423'
      c.font = '700 100px D'
      c.scale(0.001, 0.001)
      c.fillText('01', 61, 132)
      c.font = '500 36px D'
      c.fillText(groups[group], 63, 914)
      c.fillText(posts.filter((p) => p.group === groups[group]).length + ' essays', 700, 912)
      for (let l = 0; l < 65; l++) c.fillRect(68 + 13 * l, 392, 4, 150 + 90 * sin(l / 11))
      c.restore()
    }
  }
}
