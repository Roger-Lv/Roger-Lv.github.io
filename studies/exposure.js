let portrait, ai
export async function ready() {
  portrait = new Image()
  portrait.src = '/about/portrait.webp'
  await portrait.decode()
  const s = document.createElement('canvas')
  s.width = 128
  s.height = 192
  const g = s.getContext('2d')
  g.drawImage(portrait, 0, 0, 128, 192)
  ai = g.getImageData(0, 0, 128, 192).data
}
export function draw({ ctx: c, w, h, time: t, x, y, index, list }) {
  const small = w < 680,
    R = Math.min(w * 0.35, h * (small ? 0.15 : 0.222)),
    cx = w * (small ? 0.5 : 0.694),
    cy = h * (small ? 0.55 : 0.49),
    cell = R / 64
  c.fillStyle = '#0e1414'
  c.fillRect(cx - R - 10, cy - R * 1.5 - 10, R * 2 + 20, 3 * R + 20)
  c.drawImage(portrait, cx - R, cy - 1.5 * R, 2 * R, R * 3)
  c.fillStyle = ['#e2ff64', '#b3ffcf', '#ffc181', '#b69cff', '#f4e1cf', '#fc819d'][index]
  c.beginPath()
  for (let j = 0; j < 192; j++)
    for (let i = 0; i < 128; i++) {
      const v = ai[(j * 128 + i) * 4 + 1] / 255
      const px = cx - R + cell * i,
        py = cy - 1.5 * R + cell * j
      const d = Math.hypot(px - x * w, py - y * h) / R
      const radius =
        cell * v * 0.86 * Math.min(1, Math.max(0, d * 4 - 1.7 + 0.13 * Math.cos(j * 0.18 + t)))
      c.rect(px - radius, py - radius, 2 * radius, 2 * radius)
    }
  c.fill()
  c.save()
  c.beginPath()
  c.rect(cx - R - 9, cy - R * 1.5 - 9, R * 2 + 18, 3 * R + 18)
  c.clip()
  c.globalCompositeOperation = 'difference'
  c.fillStyle = 'white'
  c.font = '900 ' + R * 0.13 + 'px A'
  for (let i = 0; i < list.length; i += 3) {
    const u = (i * 40 + t * 20) % (R * 3)
    c.fillText(list[i].tags.join(' / '), cx - R, cy - R * 1.5 + u)
  }
  c.restore()
}
