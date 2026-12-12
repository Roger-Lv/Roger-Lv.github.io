// March a regular lattice once. For each cell only visit levels crossing its range.
export function terrain (ctx, time, relief, inks, pointer, compact = false) {
  const pitch = compact ? 9 : 6
  const columns = Math.ceil(900 / pitch)
  const rows = Math.ceil(540 / pitch)
  const values = new Float32Array((columns + 1) * (rows + 1))
  const phase = time * Math.PI / 16
  const tilt = .24 * Math.cos(phase)
  const drift = .35 * Math.sin(phase)
  for (let j = 0; j <= rows; j++) {
    for (let i = 0; i <= columns; i++) {
      const x = (i * pitch - 452) / 138
      const y = (j * pitch - 265) / 120
      const u = x + .19 * Math.sin(2.5 * y + drift) + tilt
      const v = y + .28 * Math.sin(1.8 * x + drift) + .12 * Math.cos(3 * x - y)
      const a = Math.exp(-.59 * (u + 1.05) ** 2 - 1.06 * (v - .36) ** 2)
      const b = Math.exp(-.88 * (u - 1.08) ** 2 - .99 * (v + .28 + drift) ** 2)
      const saddle = Math.exp(-1.75 * u * u - 2 * (v + .44) ** 2)
      let h = 30 * a + relief * b - 8 * saddle
      if (pointer) {
        const r2 = ((i * pitch - pointer.x) ** 2 + (j * pitch - pointer.y) ** 2) / 12500
        h += 8 * pointer.force * Math.exp(-r2)
      }
      values[j * (columns + 1) + i] = h
    }
  }
  const paths = contours(values, columns, rows, pitch, 48)
  ctx.lineCap = 'round'
  paths.forEach((path, k) => {
    ctx.lineWidth = (k % 5 ? 1 : 1.75) * (compact ? 1.35 : 1)
    ctx.strokeStyle = k % 5 ? inks[0] : inks[1]
    ctx.globalAlpha = k % 5 ? .56 : .95
    ctx.stroke(path)
  })
}

// The Atlas uses the same isoline extraction on a sampled article density field.
export function contours (values, columns, rows, pitch, levels) {
  const paths = Array.from({ length: levels }, () => new Path2D())
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < columns; i++) {
      const index = j * (columns + 1) + i
      const a = values[index], b = values[index + 1]
      const c = values[index + columns + 2], d = values[index + columns + 1]
      const low = Math.max(1, Math.ceil(Math.min(a, b, c, d)))
      const high = Math.min(paths.length - 1, Math.max(a, b, c, d))
      const x = i * pitch, y = j * pitch
      for (let k = low; k <= high; k++) {
        const points = []
        if ((a < k) !== (b < k)) points.push([x + pitch * (k - a) / (b - a), y])
        if ((b < k) !== (c < k)) points.push([x + pitch, y + pitch * (k - b) / (c - b)])
        if ((c < k) !== (d < k)) points.push([x + pitch * (k - d) / (c - d), y + pitch])
        if ((d < k) !== (a < k)) points.push([x, y + pitch * (k - a) / (d - a)])
        if (points.length === 4 && ((a < k) === ((a + b + c + d) / 4 < k))) points.push(points.shift())
        for (let n = 0; n < points.length; n += 2) {
          paths[k].moveTo(...points[n])
          paths[k].lineTo(...points[n + 1])
        }
      }
    }
  }
  return paths
}
