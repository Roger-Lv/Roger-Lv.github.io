// Two damped radial waves and an A–A′ section through the same samples.
const compact = matchMedia('(max-width: 700px)').matches
const columns = compact ? 80 : 112
const rows = compact ? 34 : 48
const section = Math.round(rows * .65)
const width = 1536
const height = 880

const pen = '#efe5d0'
const finePen = '#928571'
const cut = '#ffca85'
const dust = ['#c8d5ca', '#edae69', '#8abebb', '#f3efe0']

function mix (a, b, t) {
  return a.map((v, i) => Math.round(v + (b[i] - v) * t))
}
const rgb = color => 'rgb(' + color.join(',') + ')'

function wave (x, y, cx, cy, strength) {
  const dx = x - cx
  const radius = Math.hypot(dx, 1.08 * (y - cy))
  const amplitude = strength * Math.exp(-(1.50 - 0.52 * Math.tanh(dx * 1.4)) * (radius / 1.62) ** 1.32)
  const angle = 3.45 * radius + 0.08 * radius * radius
  return [amplitude * Math.cos(angle), amplitude * Math.sin(angle)]
}

function createMesh () {
  return Array.from({ length: rows + 1 }, (_, i) => {
    const y = -2 + 3.9 * i / rows
    return Array.from({ length: columns + 1 }, (_, j) => {
      const x = -3.7 + 8.15 * j / columns
      const [a, b] = wave(x, y, -1.13, -0.63, 1.44)
      const [c, d] = wave(x, y, 0.42, 0.52, 1.12)
      return { x: 716 + (x + 0.48 * y) * 140, base: 345 + (-0.095 * x + 0.60 * y) * 133, a, b, c, d, y: 0, z: 0 }
    })
  })
}

// A fixed set of samples lets the ink disperse continuously without flickering.
function createGrains () {
  let seed = 72891
  function random () {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed / 4294967296
  }
  const bands = [[], [], [], []]
  for (let i = 0; i < (compact ? 4600 : 8700); i++) {
    const x = -1.95 + random() * 6.7
    const y = -2.04 + random() * 4.03
    const px = 716 + (x + 0.48 * y) * 140
    const spread = Math.max(0, Math.min(1, (px - 780) / 620))
    if (random() > 0.94 * spread ** 1.24) continue
    const [a, b] = wave(x, y, -1.13, -0.63, 1.44)
    const [c, d] = wave(x, y, 0.42, 0.52, 1.12)
    const direction = random() * Math.PI * 2
    const reach = spread ** 2.5 * (5 + 64 * random() ** 2)
    const dx = reach * Math.cos(direction)
    const dy = reach * Math.sin(direction)
    const band = Math.floor(random() * bands.length)
    bands[band].push({ x: px, base: 345 + (-0.095 * x + 0.60 * y) * 133,
      a, b, c, d, dx, dy, size: 1.55 + 1.95 * random() })
  }
  return bands
}

function line (ctx, points, color, weight) {
  ctx.strokeStyle = color
  ctx.lineWidth = weight
  ctx.beginPath()
  ctx.moveTo(points[0].x, points[0].y)
  for (let j = 1; j < points.length; j++) ctx.lineTo(points[j].x, points[j].y)
  ctx.stroke()
}

const traceLeft = 139
const traceWidth = width - 2 * traceLeft
const traceY = point => 747 - 70 * point.z

// Use the material coordinates (before displacement) for both ink and section.
function disturbance (point, probe, phase) {
  if (probe.force < .002) return 0
  const dx = (point.x - probe.x) / 138
  const dy = (point.base - probe.y) / 90
  const r2 = dx * dx + dy * dy
  if (r2 > 8) return 0
  return .55 * probe.force * Math.exp(-.92 * r2) * Math.cos(5 * Math.sqrt(r2) - 1.7 * phase)
}

function paint (ctx, mesh, grains, seconds, strokeScale, sample, probe) {
  const phase = seconds * Math.PI / 7.5
  const ca = Math.cos(phase), sa = Math.sin(phase)
  const cb = Math.cos(phase * 0.75 + 0.36), sb = Math.sin(phase * 0.75 + 0.36)
  for (const row of mesh) {
    for (const p of row) {
      p.z = p.a * ca + p.b * sa + p.c * cb + p.d * sb + disturbance(p, probe, phase)
      p.y = p.base - p.z * 161
    }
  }
  ctx.setTransform(ctx.canvas.width / width, 0, 0, ctx.canvas.height / height, 0, 0)
  ctx.clearRect(0, 0, width, height)
  ctx.lineJoin = 'round'
  ctx.lineCap = 'round'
  // Interpolate the two tangents of the moving surface to light each strip.
  // Brass at grazing angles, cool oxidised metal in the folds.
  for (let i = 1; i <= rows; i++) {
    const back = mesh[i - 1], front = mesh[i]
    const wash = ctx.createLinearGradient(front[0].x, 0, front[columns].x, 0)
    const near = i / rows
    for (let j = 0; j <= columns; j += 4) {
      const l = front[Math.max(0, j - 1)], r = front[Math.min(columns, j + 1)]
      const dx = (r.z - l.z) * 140 / (r.x - l.x)
      const dy = (front[j].z - back[j].z) * rows / 3.9
      const norm = 1 / Math.sqrt(1 + dx * dx + dy * dy)
      const diffuse = Math.max(0, (.62 * dx + .52 * dy + .58) * norm)
      const rim = Math.pow(Math.max(0, (-.32 * dx - .65 * dy + .69) * norm), 14)
      const height = Math.max(0, Math.min(1, front[j].z * .65 + .33))
      const body = mix([15, 24, 25], [60, 110, 111], .18 + .74 * diffuse)
      const lit = mix(body, [188, 142, 84], height * diffuse * .85)
      wash.addColorStop(j / columns, rgb(mix(lit, [238, 220, 183], rim * .75)))
    }
    ctx.beginPath()
    ctx.moveTo(back[0].x, back[0].y)
    for (let j = 1; j <= columns; j++) ctx.lineTo(back[j].x, back[j].y)
    for (let j = columns; j >= 0; j--) ctx.lineTo(front[j].x, front[j].y)
    ctx.fillStyle = wash
    ctx.fill()
    ctx.globalAlpha = .28 + .43 * near
    line(ctx, back, pen, 1.32 * strokeScale)
    ctx.beginPath()
    for (let j = 0; j <= columns; j += 4) {
      ctx.moveTo(back[j].x, back[j].y)
      ctx.lineTo(front[j].x, front[j].y)
    }
    ctx.strokeStyle = '#c7ded4'
    ctx.lineWidth = 1.65 * strokeScale
    ctx.stroke()
    ctx.globalAlpha = 1
    if (i === rows || i % 6 === 0) line(ctx, front, '#efdcba', 2.1 * strokeScale)
    if (i === section || i - 1 === section) {
      line(ctx, mesh[section], '#472d19', 9)
      line(ctx, mesh[section], cut, 5.8)
    }
  }
  // Erase the outgoing edge before depositing the loose grains on the same wave.
  const fade = ctx.createLinearGradient(755, 0, 1410, 0)
  fade.addColorStop(0, 'rgba(0,0,0,0)')
  fade.addColorStop(0.28, 'rgba(0,0,0,.06)')
  fade.addColorStop(0.54, 'rgba(0,0,0,.51)')
  fade.addColorStop(0.82, 'rgba(0,0,0,.95)')
  fade.addColorStop(1, '#000')
  ctx.globalCompositeOperation = 'destination-out'
  ctx.fillStyle = fade
  ctx.fillRect(0, 0, width, height)
  ctx.globalCompositeOperation = 'source-over'

  const drift = .9 + .46 * Math.sin(phase * .5)
  const lift = 1.15 + .36 * Math.cos(phase * .5)
  grains.forEach((band, i) => {
    ctx.fillStyle = dust[i]
    ctx.globalAlpha = [0.73, 0.60, 0.67, 0.77][i]
    for (const g of band) {
      const z = g.a * ca + g.b * sa + g.c * cb + g.d * sb + disturbance(g, probe, phase)
      const size = g.size * (0.85 + 0.20 * strokeScale)
      // The phase derivative shears the plume instead of introducing more grains.
      const velocity = -g.a * sa + g.b * ca + .75 * (g.d * cb - g.c * sb)
      const shear = (.47 * z + .43 * velocity) * (i + 1)
      ctx.fillRect(g.x + g.dx * drift - g.dy * shear, g.base - 161 * z + g.dy * lift + g.dx * shear, size, size)
    }
  })
  ctx.globalAlpha = 1

  const base = 747, left = traceLeft, right = left + traceWidth
  ctx.beginPath()
  for (let i = 0; i <= 48; i++) {
    const x = left + (right - left) * i / 48
    const length = i % 6 ? 4 : 11
    ctx.moveTo(x, base - length)
    ctx.lineTo(x, base + length)
  }
  ctx.strokeStyle = finePen
  ctx.lineWidth = 1.6
  ctx.stroke()
  ctx.setLineDash([4, 8])
  line(ctx, [{ x: left, y: base }, { x: right, y: base }], finePen, 1.25)
  ctx.setLineDash([])
  const trace = mesh[section].map((p, j) => ({ x: left + (right - left) * j / columns, y: traceY(p) }))
  line(ctx, trace, cut, 4)
  ctx.fillStyle = pen
  ctx.font = 'italic 26px Georgia, serif'
  for (const profile of [mesh[section], trace]) {
    ctx.textAlign = 'right'
    ctx.fillText('A', profile[0].x - 12, profile[0].y + 8)
    ctx.textAlign = 'left'
    ctx.fillText('A′', profile[columns].x + 12, profile[columns].y + 8)
  }
  if (sample !== null) {
    const j = Math.min(columns - 1, Math.floor(sample))
    const t = sample - j
    ctx.fillStyle = cut
    ctx.strokeStyle = '#352b22'
    ctx.lineWidth = 3 * strokeScale
    ctx.beginPath()
    for (const profile of [mesh[section], trace]) {
      const a = profile[j], b = profile[j + 1]
      ctx.lineTo(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t)
    }
    ctx.setLineDash([5, 7])
    ctx.strokeStyle = cut
    ctx.stroke()
    ctx.setLineDash([])
    ctx.strokeStyle = '#352b22'
    for (const profile of [trace, mesh[section]]) {
      const a = profile[j], b = profile[j + 1]
      ctx.beginPath()
      ctx.arc(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t, 7 * strokeScale, 0, 2 * Math.PI)
      ctx.fill()
      ctx.stroke()
    }
  }
}

function mount (figure) {
  const canvas = figure.querySelector('canvas')
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  const button = figure.querySelector('button')
  const motion = matchMedia('(prefers-reduced-motion: reduce)')
  const mesh = createMesh()
  const grains = createGrains()
  let inView = false, paused = false
  let frame = 0, last = 0, elapsed = 0, strokeScale = 1

  let sample = null, target = null
  const probe = { x: 700, y: 346, force: 0 }
  let interval = 1000 / (compact ? 30 : 60)

  function draw () {
    paint(ctx, mesh, grains, elapsed, strokeScale, sample, probe)
  }
  function tick (now) {
    if (last === 0 || now - last >= interval - 1) {
      if (last) elapsed += Math.min(now - last, 100) / 1000
      const ease = 1 - Math.exp(-Math.min(100, now - last) / 180)
      probe.force += ((target ? 1 : 0) - probe.force) * ease
      if (target) {
        probe.x += (target.x - probe.x) * ease
        probe.y += (target.y - probe.y) * ease
      }
      last = now
      const start = performance.now()
      draw()
      if (performance.now() - start > 14) interval = Math.min(80, interval * 1.2)
    }
    frame = requestAnimationFrame(tick)
  }
  function playback () {
    cancelAnimationFrame(frame)
    last = 0
    button.hidden = motion.matches
    if (motion.matches) { elapsed = 0; probe.force = 0; target = null }
    if (inView && !document.hidden) draw()
    if (inView && !paused && !motion.matches && !document.hidden) frame = requestAnimationFrame(tick)
  }
  function resize () {
    const density = Math.max(1.5, Math.min(devicePixelRatio || 1, 2))
    const cssWidth = Math.max(1, canvas.clientWidth)
    strokeScale = Math.max(1, Math.min(1.55, 565 / cssWidth))
    canvas.width = Math.max(1, Math.round(cssWidth * density))
    canvas.height = Math.max(1, Math.round(canvas.clientHeight * density))
    draw()
  }
  canvas.hidden = false
  resize()
  figure.classList.add('is-live')
  function select (next) {
    if (sample === next) return
    sample = next
    if (paused || motion.matches || !inView) draw()
  }
  figure.addEventListener('pointermove', event => {
    if (event.pointerType === 'touch' || event.target === button) { target = null; return select(null) }
    const rect = canvas.getBoundingClientRect()
    const x = (event.clientX - rect.left) * width / rect.width
    const y = (event.clientY - rect.top) * height / rect.height
    const position = (x - traceLeft) / traceWidth * columns
    target = null
    if (position < 0 || position > columns) return select(null)
    if (!paused && !motion.matches && y > 40 && y < 635) {
      // Project onto the nearest visible row, accounting for the height of a crest.
      let distance = Infinity
      for (const row of mesh) {
        const col = Math.round((x - row[0].x) / (row[columns].x - row[0].x) * columns)
        const point = row[col]
        if (point && Math.abs(point.y - y) < distance) {
          distance = Math.abs(point.y - y)
          target = { x, y: point.base }
        }
      }
      if (distance > 80) target = null
    }
    const j = Math.min(columns - 1, Math.floor(position))
    const y0 = traceY(mesh[section][j]), y1 = traceY(mesh[section][j + 1])
    const curveY = (y0 + (y1 - y0) * (position - j)) * rect.height / height
    const row = mesh[section]
    const probeIndex = (x - row[0].x) / (row[columns].x - row[0].x) * columns
    if (Math.abs(event.clientY - rect.top - curveY) <= 16) select(position)
    else select(target && probeIndex > 0 && probeIndex <= columns ? probeIndex : null)
  })
  figure.addEventListener('pointerleave', () => { target = null; select(null) })
  button.addEventListener('click', () => {
    paused = !paused
    button.setAttribute('aria-label', paused ? 'Play animation' : 'Pause animation')
    button.title = button.getAttribute('aria-label')
    button.classList.toggle('is-paused', paused)
    playback()
  })
  new ResizeObserver(resize).observe(figure)
  new IntersectionObserver(([entry]) => { inView = entry.isIntersecting; playback() }).observe(figure)
  new MutationObserver(draw).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
  document.addEventListener('visibilitychange', playback)
  motion.addEventListener('change', playback)
}

const figure = document.querySelector('.echo-figure')
if (figure && window.ResizeObserver && window.IntersectionObserver) mount(figure)
