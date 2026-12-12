import { stage, inks } from './stage.js'
import { terrain } from './terrain.js'

const tau = 2 * Math.PI
function dot (ctx, x, y, radius, color) {
  ctx.beginPath()
  ctx.arc(x, y, radius, 0, tau)
  ctx.fillStyle = color
  ctx.fill()
}

function lorenz (rho) {
  // Midpoint integration. Retain a long orbit so a paused plate is still legible.
  let x = .1, y = 1, z = 1
  const trajectory = []
  const h = .006
  for (let i = 0; i < 25000; i++) {
    const u = x + h * 5 * (y - x)
    const v = y + h / 2 * (x * (rho - z) - y)
    const w = z + h / 2 * (x * y - 8 * z / 3)
    x += h * 10 * (v - u)
    y += h * (u * (rho - w) - v)
    z += h * (u * v - 8 * w / 3)
    trajectory.push([x, y, z])
  }
  return (ctx, t, colors) => {
    const angle = .55 + .24 * Math.sin(t * tau / 31)
    const cos = Math.cos(angle), sin = Math.sin(angle)
    let path = new Path2D()
    const scale = 465 / (rho * 1.6 + 6)
    const cursor = Math.floor((t * 110 + 5500) % trajectory.length)
    let head
    for (let i = 0; i < trajectory.length; i++) {
      const [x, y, z] = trajectory[i]
      const px = 450 + scale * 1.42 * (x * cos + y * sin)
      const py = 270 - scale * (z - rho + 2)
      path.lineTo(px, py)
      if (i === cursor) head = [px, py]
      if (i % 450 === 0 || i === trajectory.length - 1) {
        ctx.strokeStyle = colors[x > 0 ? 1 : 0]
        ctx.globalAlpha = .37
        ctx.lineWidth = .93
        ctx.stroke(path)
        // Start a fresh stroke without losing continuity at the boundary.
        path = new Path2D()
        path.moveTo(px, py)
      }
    }
    ctx.globalAlpha = 1
    dot(ctx, ...head, 5, colors[2])
  }
}

function diffusion (feed, compact) {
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
  return (ctx, time, colors) => {
    const steps = Math.min(9, Math.floor((time - elapsed) * 115))
    for (let i = 0; i < steps; i++) step()
    elapsed += steps / 115
    const palette = colors.map(hex => [1, 3, 5].map(n => parseInt(hex.slice(n, n + 2), 16)))
    for (let i = 0; i < size; i++) {
      const index = 4 * i, level = v[i]
      const rgb = palette[level > .31 ? 1 : 0]
      pixels.data[index] = rgb[0]
      pixels.data[index + 1] = rgb[1]
      pixels.data[index + 2] = rgb[2]
      pixels.data[index + 3] = Math.max(0, (level - .045) * 840)
    }
    ink.putImageData(pixels, 0, 0)
    ctx.drawImage(plate, 0, 0, 900, 540)
  }
}

function flow (strength, compact) {
  return (ctx, t, colors) => {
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

function fourier (terms) {
  const frequencies = [1, -3, 5, -7, 9, -11, 13, -15, 17].slice(0, terms)
  function position (angle, ctx, colors) {
    let x = 450, y = 270
    for (const f of frequencies) {
      const r = 155 / Math.abs(f) ** 1.28
      const u = x + r * Math.cos(angle * f), v = y + r * Math.sin(angle * f)
      if (ctx) {
        ctx.beginPath()
        ctx.arc(x, y, r, 0, tau)
        ctx.lineWidth = .85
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
  return (ctx, t, colors) => {
    const phase = .58 + t * tau / 16
    for (let n = 0; n < 26; n++) {
      ctx.beginPath()
      for (let i = 0; i <= 480; i++) {
        const [x, y] = position(phase - tau * i / 480)
        const s = 1 - n * .015
        ctx.lineTo(450 + (x - 450) * s, 270 + (y - 270) * s)
      }
      ctx.globalAlpha = n ? .29 : 1
      ctx.lineWidth = n ? .85 : 2.8
      ctx.strokeStyle = colors[1]
      ctx.stroke()
    }
    ctx.globalAlpha = .85
    dot(ctx, ...position(phase, ctx, colors), 5, colors[2])
  }
}

function braid(q, compact){
  const count=compact?72:144
  return (ctx,t,colors)=>{
    const tilt=.65+.46*Math.sin(t*.24),theta=t*.14
    for(let i=0;i<count;i++){
      const u=i/count
      ctx.strokeStyle=colors[u<.5?1:2]
      ctx.lineWidth=compact?1.4:1
      ctx.globalAlpha=.25+.55*Math.pow(Math.cos(14*u+t),8)
      ctx.beginPath()
      for(let j=0;j<=420;j++){
        const a=j/420*tau,b=q*a+u*1.7+.56*Math.sin(theta)
        const radius=168+78*Math.cos(b)
        const x=radius*Math.cos(2*a+theta),y=radius*Math.sin(2*a+theta),z=78*Math.sin(b)
        ctx.lineTo(450+x,270-y*Math.cos(tilt)+z*Math.sin(tilt))
      }
      ctx.stroke()
    }
  }
}
const experiments = {
  braid: ['绕管身圈数 q', 1, 9, 1, 3, braid, 'p = 2   /   T(p, q)'],
  lorenz: ['ρ', 22, 38, 1, 28, lorenz, 'σ = 10     β = 8/3'],
  diffusion: ['补给率 F', .024, .06, .001, .036, diffusion, 'Gray–Scott     k = 0.061'],
  flow: ['涡旋强度', 20, 230, 5, 140, flow, 'v(x, y)    ·    2 vortices'],
  fourier: ['谐波项数', 1, 9, 1, 5, fourier, 'Σ rₙ exp(iωₙt)'],
  terrain: ['右峰高度', 10, 37, 1, 25, value => (ctx, t, colors) => terrain(ctx, t, value, colors, pointer), 'Δh = 1']
}
const root = document.querySelector('.instrument')
const canvas = root.querySelector('canvas')
const slider = root.querySelector('input')
const play = root.querySelector('[data-play]')
const elapsed = root.querySelector('.lab-scale output')
let render, pointer, current
const clock = stage(canvas, ({ ctx, width, height, dark, time }) => {
  ctx.scale(width / 900, height / 540)
  render(ctx, time, inks(dark))
  const label = 't = ' + time.toFixed(1) + ' s'
  if (elapsed.textContent !== label) elapsed.textContent = label
}, { onChange: running => { play.textContent = running ? '暂停' : '播放' } })

function change () {
  const value = Number(slider.value)
  root.querySelector('label output').textContent = slider.value
  render = experiments[current][5](value, canvas.clientWidth < 520)
  clock.reset()
}
function choose () {
  current = Object.hasOwn(experiments, location.hash.slice(1)) ? location.hash.slice(1) : 'braid'
  pointer = null
  const [label, min, max, step, value, , equation] = experiments[current]
  for (const link of root.querySelectorAll('nav a')) {
    const selected = link.hash.slice(1) === current
    link.setAttribute('aria-current', String(selected))
    if (selected) canvas.setAttribute('aria-label', link.textContent)
  }
  for (const note of root.querySelectorAll('.lab-notes p')) note.hidden = note.dataset.kind !== current
  root.querySelector('.lab-scale span').textContent = equation
  root.querySelector('label span').textContent = label
  Object.assign(slider, { min, max, step, value })
  change()
}
if (clock) {
  root.classList.add('ready')
  root.querySelector('.lab-controls').hidden = false
  for (const note of root.querySelectorAll('.lab-notes p')) {
    note.dataset.kind = note.id
    note.removeAttribute('id')
  }
  choose()
  root.querySelector('nav').addEventListener('click', e => {
    if (!e.target.matches('a') || e.metaKey || e.ctrlKey || e.shiftKey) return
    e.preventDefault()
    history.replaceState(null, '', e.target.hash)
    choose()
  })
  addEventListener('hashchange', choose)
  slider.addEventListener('input', change)
  play.addEventListener('click', () => { clock.playing = !clock.playing })
  root.querySelector('[data-reset]').addEventListener('click', choose)
  canvas.addEventListener('pointermove', e => {
    if (current !== 'terrain' || !clock.playing) return
    pointer = { x: e.offsetX / canvas.clientWidth * 900, y: e.offsetY / canvas.clientHeight * 540, force: 1 }
  })
  canvas.addEventListener('pointerleave', () => { pointer = null })
}
