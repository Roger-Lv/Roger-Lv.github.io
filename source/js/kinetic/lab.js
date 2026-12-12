import { stage, inks } from './stage.js'
import { terrain } from './terrain.js'

const tau = 2 * Math.PI
function dot (ctx, x, y, radius, color) {
  ctx.beginPath()
  ctx.arc(x, y, radius, 0, tau)
  ctx.fillStyle = color
  ctx.fill()
}

function lorenz (compact) {
  // Midpoint integration. Retain a long orbit so a paused plate is still legible.
  let x = .1, y = 1, z = 1
  // Integrate forward in the same orbit as rho moves. Rebuilding a chaotic
  // path from its seed on each parameter change would flicker.
  const size = compact ? 7900 : 14500
  const trajectory = new Float32Array(size * 3)
  let write = 0, elapsed = 0
  const h = .006
  function step (rho) {
    const u = x + h * 5 * (y - x)
    const v = y + h / 2 * (x * (rho - z) - y)
    const w = z + h / 2 * (x * y - 8 * z / 3)
    x += h * 10 * (v - u)
    y += h * (u * (rho - w) - v)
    z += h * (u * v - 8 * w / 3)
    trajectory[write++] = x
    trajectory[write++] = y
    trajectory[write++] = z
    if (write === trajectory.length) write = 0
  }
  for (let i = 0; i < size; i++) step(28)
  return (ctx, t, colors, drive) => {
    const rho = 28 + 2.6 * Math.sin(t * tau / 26) + drive * 1.3
    while (elapsed < t) {
      step(rho)
      elapsed += 1 / 184
    }
    const angle = .51 + .25 * Math.sin(t * tau / 31)
    const cos = Math.cos(angle), sin = Math.sin(angle)
    let path = new Path2D()
    const scale = 8.55
    for (let i = 0; i < size; i++) {
      const j = (write + i * 3) % trajectory.length
      const px = 450 + scale * 1.44 * (trajectory[j] * cos + trajectory[j + 1] * sin)
      const py = 270 - scale * (trajectory[j + 2] - 26)
      path.lineTo(px, py)
      if (i % 180 === 0 || i === size - 1) {
        ctx.strokeStyle = colors[trajectory[j] > 0 ? 1 : 0]
        ctx.globalAlpha = .13 + .43 * i / size
        ctx.lineWidth = compact ? 1.32 : 1.02
        ctx.stroke(path)
        path = new Path2D()
        path.moveTo(px, py)
      }
      if (i === size - 1) {
        ctx.globalAlpha = 1
        dot(ctx, px, py, 5, colors[2])
      }
    }
  }
}

function diffusion (compact) {
  let feed = .036, occupancy = .25
  const w = compact ? 150 : 240, h = w * .6
  const size = w * h
  let u = new Float32Array(size).fill(1), v = new Float32Array(size)
  let a = new Float32Array(size), b = new Float32Array(size)
  const plate = document.createElement('canvas')
  plate.width = w
  plate.height = h
  const ink = plate.getContext('2d')
  const pixels = ink.createImageData(w, h)
  // A loose phyllotactic seed bed leaves room for isolated fronts to meet.
  const seeds = compact ? 22 : 48
  for (let n = 0; n < seeds; n++) {
    const angle = n * 2.399963
    const r = Math.sqrt(n / seeds)
    const x = Math.round(w * (.5 + .39 * r * Math.cos(angle)))
    const y = Math.round(h * (.5 + .36 * r * Math.sin(angle)))
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        if (dx * dx + dy * dy > 13 + n % 4) continue
        const index = (y + dy) * w + x + dx
        v[index] = .7
        u[index] = .3
      }
    }
  }
  function step () {
    for (let j = 1; j < h - 1; j++) {
      for (let i = j * w + 1; i < (j + 1) * w - 1; i++) {
        const uvv = u[i] * v[i] * v[i]
        const du = u[i - 1] + u[i + 1] + u[i - w] + u[i + w] - 4 * u[i]
        const dv = v[i - 1] + v[i + 1] + v[i - w] + v[i + w] - 4 * v[i]
        a[i] = u[i] + .16 * du - uvv + feed * (1 - u[i])
        b[i] = v[i] + .08 * dv + uvv - (feed + .061) * v[i]
      }
    }
    ;[u, a] = [a, u]
    ;[v, b] = [b, v]
  }
  a.fill(1)
  for (let i = 0; i < 85; i++) step()
  let elapsed = 0
  return (ctx, time, colors, drive) => {
    // Feedback from the occupied area limits crowding as the fronts spread.
    feed = .036 + .004 * Math.sin(time * tau / 28) + .002 * drive
      + Math.max(-.003, Math.min(.003, (.25 - occupancy) * .012))
    let covered = 0
    const steps = Math.min(9, Math.floor((time - elapsed) * 115))
    for (let i = 0; i < steps; i++) step()
    elapsed += steps / 115
    const palette = colors.map(hex => [1, 3, 5].map(n => parseInt(hex.slice(n, n + 2), 16)))
    for (let i = 0; i < size; i++) {
      const index = 4 * i, level = v[i]
      if (level > .18) covered++
      const rgb = palette[level > .31 ? 1 : 0]
      pixels.data[index] = rgb[0]
      pixels.data[index + 1] = rgb[1]
      pixels.data[index + 2] = rgb[2]
      pixels.data[index + 3] = Math.max(0, (level - .045) * 840)
    }
    occupancy = covered / size
    ink.putImageData(pixels, 0, 0)
    ctx.drawImage(plate, 0, 0, 900, 540)
  }
}

function flow (compact) {
  return (ctx, t, colors, drive) => {
    const strength = 130 + 58 * Math.sin(t * tau / 16) + drive * 21
    const swing = 52 * Math.cos(t * tau / 24)
    const count = compact ? 108 : 189
    for (let i = 0; i < count; i++) {
      let x = 26, y = 34 + 472 * i / count
      ctx.beginPath()
      ctx.moveTo(x, y)
      for (let j = 0; j < 400; j++) {
        const y1 = y - 270 - swing, y2 = y - 270 + swing
        const a = strength / (2700 + (x - 320) ** 2 + y1 ** 2)
        const b = strength / (2700 + (x - 580) ** 2 + y2 ** 2)
        const vx = 1 - a * y1 + b * y2
        const vy = a * (x - 320) - b * (x - 580)
        const step = 3.6 / Math.hypot(vx, vy)
        x += vx * step
        y += vy * step
        if (x > 874 || y < 18 || y > 522) break
        ctx.lineTo(x, y)
      }
      ctx.strokeStyle = colors[i % 11 === 0 ? 2 : i < count / 2 ? 1 : 0]
      ctx.globalAlpha = i % 11 === 0 ? .94 : .6
      ctx.lineWidth = i % 11 === 0 ? 1.75 : .85
      ctx.stroke()
    }
  }
}

function fourier (compact) {
  // Fade partials continuously. Compute a single closed outline and reuse
  // it at each depth, so small changes in harmonic weight stay coherent.
  const frequencies = [1, -3, 5, -7, 9, -11, 13, -15, 17]
  const radii = new Float32Array(frequencies.length)
  const samples = compact ? 300 : 520
  const traces = compact ? 16 : 26
  function position (angle, ctx, colors) {
    let x = 0, y = 0
    for (let i = 0; i < radii.length; i++) {
      const r = radii[i]
      if (!r) continue
      const a = frequencies[i] * angle
      const u = x + r * Math.cos(a), v = y + r * Math.sin(a)
      if (ctx) {
        ctx.beginPath()
        ctx.arc(x, y, r, 0, tau)
        ctx.lineWidth = compact ? 1.5 : 1
        ctx.strokeStyle = colors[0]
        ctx.stroke()
        ctx.beginPath()
        ctx.moveTo(x, y)
        ctx.lineTo(u, v)
        ctx.stroke()
        dot(ctx, x, y, 2.7, colors[2])
      }
      x = u
      y = v
    }
    return [x, y]
  }
  return (ctx, t, colors, drive) => {
    const phase = .58 + t * tau / 15
    const depth = 5.5 + 3.4 * Math.sin(t * tau / 19) + drive
    for (let i = 0; i < radii.length; i++) {
      const blend = Math.max(0, Math.min(1, depth - i))
      radii[i] = 152 * blend * blend * (3 - 2 * blend) / Math.abs(frequencies[i]) ** 1.28
    }
    const path = new Path2D()
    for (let i = 0; i <= samples; i++) path.lineTo(...position(tau * i / samples))
    ctx.translate(450, 270)
    for (let n = traces; n >= 0; n--) {
      const z = n / traces
      ctx.save()
      ctx.rotate(z * (.11 + .13 * Math.sin(t * .4)))
      ctx.scale(1 - z * .47, 1 - z * .47)
      ctx.globalAlpha = n ? .25 + .28 * (1 - z) : 1
      ctx.lineWidth = n ? (compact ? 1.65 : 1) : 3
      ctx.strokeStyle = colors[1]
      ctx.stroke(path)
      ctx.restore()
    }
    ctx.globalAlpha = .85
    dot(ctx, ...position(phase, ctx, colors), 5, colors[2])
  }
}

const studies = {
  lorenz: [lorenz, 'σ = 10     β = 8/3'],
  diffusion: [diffusion, 'Gray–Scott     k = 0.061'],
  flow: [flow, 'v(x, y)    ·    2 vortices'],
  fourier: [fourier, 'Σ rₙ exp(iωₙt)'],
  terrain: [compact => (ctx, t, colors, drive) =>
    terrain(ctx, t, 24 + 9 * Math.sin(t * tau / 16) + 4 * drive, colors, probe, compact), 'Δh = 1']
}
const root = document.querySelector('.instrument')
const canvas = root.querySelector('canvas')
const toggle = root.querySelector('.lab-motion')
const elapsed = root.querySelector('.lab-scale output')
const probe = { x: 450, y: 270, force: 0 }
let target, current, render, compact, drive = 0, started = 0
const clock = stage(canvas, ({ ctx, width, height, dark, time, dt }) => {
  if (!render || compact !== (width < 520)) {
    compact = width < 520
    render = studies[current][0](compact)
    started = time
  }
  const ease = 1 - Math.exp(-dt * 4)
  if (target) {
    probe.x += (target.x - probe.x) * ease
    probe.y += (target.y - probe.y) * ease
  }
  probe.force += ((target ? 1 : 0) - probe.force) * ease
  drive += ((target ? target.x / 450 - 1 : 0) - drive) * ease
  ctx.scale(width / 900, height / 540)
  render(ctx, time - started, inks(dark), drive)
  const label = 't = ' + (time - started).toFixed(1) + ' s'
  if (elapsed.textContent !== label) elapsed.textContent = label
}, { fps: 50, onChange: running => {
  toggle.dataset.running = String(running)
  toggle.title = running ? 'Pause motion' : 'Play motion'
  toggle.setAttribute('aria-label', toggle.title)
} })

function choose () {
  const key = location.hash.slice(1)
  const next = Object.hasOwn(studies, key) ? key : 'lorenz'
  if (next === current) return
  current = next
  target = render = null
  drive = probe.force = 0
  for (const link of root.querySelectorAll('nav a')) {
    const selected = link.hash.slice(1) === current
    link.setAttribute('aria-current', String(selected))
    if (selected) canvas.setAttribute('aria-label', link.textContent)
  }
  root.querySelector('.lab-scale span').textContent = studies[current][1]
  clock.reset()
}
if (clock) {
  root.classList.add('ready')
  toggle.hidden = false
  choose()
  root.querySelector('nav').addEventListener('click', e => {
    const link = e.target.closest('a')
    if (!link || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
    e.preventDefault()
    history.replaceState(history.state, '', link.hash)
    choose()
  })
  addEventListener('hashchange', choose)
  toggle.addEventListener('click', () => { clock.playing = !clock.playing })
  canvas.addEventListener('pointermove', e => {
    if (!clock.playing) return
    target = { x: e.offsetX / canvas.clientWidth * 900, y: e.offsetY / canvas.clientHeight * 540 }
  })
  canvas.addEventListener('pointerleave', () => { target = null })
}
