let sheets
export function draw({ ctx: c, w, h, time: t, x, y, index, dirty, list }) {
  if (dirty) {
    sheets = ['INFRA', 'CLOUD', 'AGENT', 'MODEL', 'SYSTEM', 'OTHER'].map((word) => {
      const a = document.createElement('canvas')
      a.width = w * 1.4
      a.height = h * 0.9
      const p = a.getContext('2d')
      p.font = '900 300px A'
      p.scale(a.width / p.measureText(word).width, a.height / 225)
      p.fillStyle = '#181413'
      p.fillText(word, 0, 218)
      return a
    })
  }
  const top = h * 0.215,
    n = sheets[index],
    bottom = h * 0.795
  for (let i = 0; i < bottom - top; i += 2) {
    const d = (top + i) / h - y,
      drift = Math.exp(-d * d * 62)
    const zoom = (1.02 + drift * 0.45) * w
    const left = (w - zoom) * x + drift * w * 0.05 * Math.sin(i * 0.049 + t * 1.4)
    c.drawImage(n, 0, (i * n.height) / (bottom - top), n.width, 4, left, top + i, zoom, 2.25)
  }
  c.fillStyle = '#ffe1a8'
  c.fillRect(0, h * y - 1, w, 2)
  c.fillStyle = '#191614'
  c.font = 'bold 12px monospace'
  for (let i = 0; i < list.length; i++) {
    const v = (i * w) / list.length
    c.fillRect(v, h * 0.81, 1, 5 + list[i].tags.length * 2)
  }
  c.fillText(list.length + ' TEXTS', w * 0.04, h * 0.86)
}
