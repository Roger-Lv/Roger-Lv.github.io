import { stage } from './stage.js'

// Coordinates are registered to the four original 480 × 320 prints.
const ink = '#104d62', brass = '#854420', white = '#fff9e7'
const clamp = x => Math.max(0, Math.min(1, x))
function marker (ctx, x, y, size = 6, color = ink) {
  ctx.fillStyle = color
  ctx.strokeStyle = white
  ctx.lineWidth = 2
  ctx.beginPath()
  ctx.arc(x, y, size, 0, 2 * Math.PI)
  ctx.fill()
  ctx.stroke()
}
function route (ctx, points, progress, color = ink) {
  if (progress <= 0) return
  const [start, c1, c2, end] = points
  ctx.beginPath()
  ctx.moveTo(...start)
  ctx.bezierCurveTo(...c1, ...c2, ...end)
  ctx.strokeStyle = white
  ctx.lineWidth = 5
  ctx.globalAlpha = .72
  ctx.stroke()
  ctx.strokeStyle = color
  ctx.lineWidth = 2.5
  ctx.stroke()
  ctx.globalAlpha = 1
  const t = clamp(progress), s = 1 - t
  const position = [0, 1].map(i => s ** 3 * start[i] + 3 * s * s * t * c1[i] + 3 * s * t * t * c2[i] + t ** 3 * end[i])
  marker(ctx, ...position, 6, color)
}
function tile (ctx, x, y, on) {
  ctx.beginPath()
  ctx.moveTo(x, y - 7)
  ctx.lineTo(x + 13, y - 1)
  ctx.lineTo(x, y + 6)
  ctx.lineTo(x - 13, y)
  ctx.closePath()
  ctx.strokeStyle = white
  ctx.lineWidth = 2
  ctx.fillStyle = on ? ink : brass
  ctx.fill()
  ctx.stroke()
}
function cluster (ctx, t) {
  const destinations = [[207, 221], [338, 205], [387, 245]]
  for (const [i, end] of destinations.entries()) {
    const start = [110 + i * 26, 102 - i * 15]
    const p = (t - .09 * i) * 2.9
    tile(ctx, ...start, p > 0)
    route(ctx, [start, [start[0] + 70, start[1] + 36], [end[0] - 82, end[1] - 43], end], p)
    if (p >= 1) tile(ctx, ...end, true)
  }
  route(ctx, [destinations[0], [231, 231], [299, 187], destinations[1]], (t - .51) * 5, brass)
  route(ctx, [destinations[1], [402, 190], [420, 228], destinations[2]], (t - .7) * 5, brass)
}
function controller (ctx, t) {
  // Desired replicas, reconciliation, then replacement of the failed worker.
  const loss = t > .47 && t < .79
  const workers = [[159, 235], [193, 241], [226, 248]]
  const desired = t < .18 ? 2 : 3
  for (let i = 0; i < desired; i++) {
    marker(ctx, 162 + i * 32, 53 + i * 6, 7)
    const p = i === 2 ? (t - .18) / .24 : (loss && i === 1 ? (t - .53) / .26 : 1)
    if (p < 1) route(ctx, [[162 + i * 32, 53 + i * 6], [152 + i * 32, 130], [170 + i * 32, 170], workers[i]], p)
    tile(ctx, ...workers[i], p >= 1)
  }
  route(ctx, [[281, 259], [281, 200], [281, 154], [281, 78]], (t - .42) * 7, brass)
}
function agents (ctx, t) {
  const leader = [233, 155]
  const tools = [[115, 212], [160, 131], [274, 249]]
  for (const [i, point] of tools.entries()) {
    const fork = [leader, [195, 130 + 22 * i], [point[0], point[1] - 60], point]
    route(ctx, fork, (t - i * .05) * 3.5)
    if (t > .44) route(ctx, fork.reverse(), (t - .44 - i * .04) * 3.7, brass)
  }
  marker(ctx, ...leader, 8)
  route(ctx, [leader, [327, 83], [290, 19], [112, 44]], (t - .79) * 5)
  if (t > .79) {
    const angle = -1.1 + clamp((t - .79) * 5) * 1.25
    route(ctx, [[112, 44], [112, 44], [112, 44], [112 + 39 * Math.cos(angle), 44 + 24 * Math.sin(angle)]], 1, brass)
  }
}
function attention (ctx, t) {
  const keys = [[66, 192], [146, 183], [215, 183], [269, 175], [340, 161]]
  const query = [437, 144]
  for (const [i, key] of keys.entries()) {
    const height = 6 + i * 31
    const p = (t - .065 * i) * 2.1
    route(ctx, [key, [key[0] + 43, height], [385, height - 28], query], p, i % 2 ? brass : ink)
  }
  if (t > .72) {
    for (let i = 0; i < 5; i++) {
      const amplitude = [21, 38, 28, 47, 18][i] * clamp((t - .72 - i * .02) * 6)
      ctx.fillStyle = i % 2 ? brass : ink
      ctx.fillRect(425 + i * 6, 137 - amplitude, 4, amplitude)
    }
  }
}

const prints = { 'gpu-islands': cluster, 'control-imprint': controller, 'agent-feedback': agents, 'token-weave': attention }
const reduced = matchMedia('(prefers-reduced-motion: reduce)')
for (const link of document.querySelectorAll('.topic-entry')) {
  const picture = link.querySelector('picture')
  const img = picture?.querySelector('img')
  if (!img) continue
  const draw = prints[img.src.split('/').pop().replace('-small.webp', '')]
  if (!draw) continue
  const canvas = document.createElement('canvas')
  canvas.setAttribute('aria-hidden', 'true')
  const mount = document.createElement('div')
  mount.className = 'live-plate'
  picture.before(mount)
  mount.append(picture, canvas)
  const clock = stage(canvas, ({ ctx, width, height, time }) => {
    const scale = Math.max(width / 480, height / 320)
    ctx.translate((width - 480 * scale) / 2, draw === agents ? 0 : (height - 320 * scale) / 2)
    ctx.scale(scale, scale)
    draw(ctx, reduced.matches ? .68 : Math.min(time / 5, 1))
    if (time >= 5 && clock.playing) clock.playing = false
  }, { playing: false })
  if (!clock) continue
  function activate () {
    clock.reset()
    clock.playing = !reduced.matches
  }
  function deactivate () {
    if (!link.matches(':hover,:focus-visible')) clock.playing = false
  }
  link.addEventListener('pointerenter', activate)
  link.addEventListener('pointerleave', deactivate)
  link.addEventListener('focus', activate)
  link.addEventListener('blur', deactivate)
}
