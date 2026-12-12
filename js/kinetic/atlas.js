import { stage, inks } from './stage.js'

const root = document.querySelector('.knowledge')
const find = selector => root.querySelector(selector)
const canvas = find('canvas')
const query = find('input[type=search]')
const group = find('.atlas-filter select')
const date = find('input[type=range]')
const all = find('input[type=checkbox]')
const picker = find('.atlas-record select')
const card = find('.atlas-card')
const status = find('[role=status]')
const tau = Math.PI * 2
const camera = { x: 0, y: 0, zoom: 1 }
let nodes = [], links = [], clusters = [], selected, tag, drag, clock
let posts, groups, months
const fold = value => value.normalize('NFKC').toLowerCase()
const shared = (a, b) => a.tags.filter(t => b.tags.includes(t))

function network () {
  const index = new Map()
  for (const node of nodes) {
    for (const key of node.tags) {
      if (!index.has(key)) index.set(key, [])
      index.get(key).push(node)
    }
  }
  links = []
  const seen = new Set()
  for (const a of nodes) {
    const scores = new Map()
    for (const key of a.tags) {
      const cohort = index.get(key)
      for (const b of cohort) {
        if (a !== b) scores.set(b, (scores.get(b) || 0) + 1 / cohort.length)
      }
    }
    a.related = [...scores.keys()].sort((x, y) => scores.get(y) - scores.get(x))
    for (const b of a.related.slice(0, 2)) {
      const key = [a.id, b.id].sort().join('/')
      if (seen.has(key)) continue
      links.push([a, b])
      seen.add(key)
    }
  }
}

function arrange (width, height) {
  const cols = Math.min(clusters.length, width < 550 ? 2 : 3)
  const rows = Math.ceil(clusters.length / cols)
  const dx = width / cols, dy = height / rows
  clusters.forEach((cluster, i) => {
    const rowSize = Math.min(cols, clusters.length - Math.floor(i / cols) * cols)
    const x = dx * (i % cols + .5 + (cols - rowSize) / 2)
    const y = dy * (Math.floor(i / cols) + .48)
    const radius = Math.min(dx * .445, dy * .38, dy * .52 - 27)
    Object.assign(cluster, { x, y, radius })
    cluster.members.forEach((node, n) => {
      const angle = 2.399963 * n + i * .92
      const r = radius * Math.sqrt((n + .45) / cluster.members.length) * .94
      node.x = x + r * Math.cos(angle)
      node.y = y + r * Math.sin(angle) * .88
    })
  })
}

function draw ({ ctx, width, height, dark }) {
  if (!nodes.length) return
  arrange(width, height)
  const palette = [...inks(dark), dark ? '#a9bc89' : '#4a6343', dark ? '#d4aea6' : '#864948']
  const ink = palette[0]
  const z = camera.zoom
  ctx.translate(width / 2 + camera.x, height / 2 + camera.y)
  ctx.scale(z, z)
  ctx.translate(-width / 2, -height / 2)
  function circle (point, radius, fill) {
    ctx.beginPath()
    ctx.arc(point.x, point.y, radius, 0, tau)
    if (fill) ctx.fill()
    else ctx.stroke()
  }
  for (const cluster of clusters) {
    const { x, y, radius, name, color } = cluster
    ctx.strokeStyle = palette[color]
    ctx.lineWidth = .75 / z
    ctx.globalAlpha = .24
    circle(cluster, radius, false)
    ctx.setLineDash([2 / z, 4 / z])
    circle(cluster, radius * .6, false)
    ctx.setLineDash([])
    ctx.beginPath()
    for (let i = 0; i < 60; i++) {
      const a = i * tau / 60
      const r = radius + (i % 5 ? 2 : 5) / z
      ctx.moveTo(x + radius * Math.cos(a), y + radius * Math.sin(a))
      ctx.lineTo(x + r * Math.cos(a), y + r * Math.sin(a))
    }
    ctx.stroke()
    ctx.globalAlpha = 1
    ctx.fillStyle = palette[color]
    ctx.font = '500 ' + (width < 550 ? 12 : 14) / Math.sqrt(z) + 'px Georgia,serif'
    ctx.textAlign = 'center'
    ctx.fillText(name, x, y + radius + 18 / Math.sqrt(z))
  }
  function connect (a, b) {
    ctx.beginPath()
    ctx.moveTo(a.x, a.y)
    ctx.quadraticCurveTo((a.x + b.x) / 2 + (b.y - a.y) * .09, (a.y + b.y) / 2 - (b.x - a.x) * .09, b.x, b.y)
    ctx.stroke()
  }
  ctx.globalAlpha = tag ? .045 : nodes.length > 160 ? .08 : .16
  ctx.lineWidth = .85 / z
  ctx.strokeStyle = ink
  for (const [a, b] of links) connect(a, b)
  const active = tag ? selected.related.filter(node => node.tags.includes(tag)) : selected.related.slice(0, 6)
  ctx.strokeStyle = palette[selected.color]
  ctx.globalAlpha = .62
  ctx.lineWidth = 1.3 / z
  for (const other of active) connect(selected, other)
  for (const node of nodes) {
    const linked = active.includes(node)
    ctx.globalAlpha = !tag || node === selected || linked ? 1 : .19
    ctx.fillStyle = palette[node.color]
    ctx.strokeStyle = palette[node.color]
    const size = (nodes.length > 160 ? 2.3 : 3.5) / Math.sqrt(z)
    circle(node, size, true)
    if (linked || selected === node) circle(node, size + (node === selected ? 5 : 2.4) / z, false)
  }
  ctx.globalAlpha = 1
}

function preview (node, center = false) {
  selected = node
  tag = null
  card.hidden = !node
  picker.hidden = !node
  clock.redraw()
  if (!node) return
  if (center && node.x !== undefined) {
    camera.x = (canvas.clientWidth / 2 - node.x) * camera.zoom
    camera.y = (canvas.clientHeight / 2 - node.y) * camera.zoom
  }
  picker.value = node.id
  find('time').textContent = node.date + '  ·  ' + node.categories.join(' / ')
  const title = find('.record-title')
  title.textContent = node.title + ' ↗'
  title.href = node.url
  find('.atlas-card p').textContent = node.summary
  const tags = find('.star-tags')
  tags.replaceChildren()
  for (const key of node.tags) {
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = key
    button.setAttribute('aria-pressed', 'false')
    button.addEventListener('click', () => {
      tag = key === tag ? null : key
      for (const item of tags.children) item.setAttribute('aria-pressed', String(item.textContent === tag))
      neighbours()
      clock.redraw()
    })
    tags.append(button)
  }
  neighbours()
}
function neighbours () {
  const slot = find('.star-neighbours')
  const related = selected.related.filter(n => !tag || n.tags.includes(tag))
  slot.textContent = related.length ? '共享标签 · ' + related.length + ' 篇' : '当前图中没有同标签文章'
  for (const other of related.slice(0, 3)) {
    const link = document.createElement('a')
    link.href = other.url
    link.textContent = other.title
    link.title = shared(other, selected).join(' · ')
    slot.append(link)
  }
}

function fit () {
  Object.assign(camera, { x: 0, y: 0, zoom: 1 })
  clock.redraw()
}
function filter () {
  const term = fold(query.value.trim())
  const cutoff = months[date.value]
  find('.atlas-date output').textContent = cutoff
  const matches = posts.filter(p => p.month <= cutoff && (!group.value || p.group === group.value) && p.text.includes(term))
  clusters = groups.map((name, color) => {
    const items = matches.filter(n => n.group === name)
    const members = all.checked || term || group.value ? items : items.slice(0, 16)
    return { name, color, members }
  }).filter(c => c.members.length)
  const shown = new Set(clusters.flatMap(c => c.members))
  nodes = matches.filter(n => shown.has(n))
  status.textContent = nodes.length ? '图中 ' + nodes.length + ' / ' + matches.length + ' 篇' : '没有匹配文章，请调整筛选条件'
  network()
  picker.replaceChildren(...nodes.map(n => new Option(n.title, n.id)))
  fit()
  preview(nodes[0])
}
function zoom (factor, x = 0, y = 0) {
  const next = Math.min(5, Math.max(1, camera.zoom * factor))
  if (next === 1) return fit()
  camera.x = x - (x - camera.x) * next / camera.zoom
  camera.y = y - (y - camera.y) * next / camera.zoom
  camera.zoom = next
  clock.redraw()
}
function local (event) {
  const rect = canvas.getBoundingClientRect()
  return [event.clientX - rect.left - rect.width / 2, event.clientY - rect.top - rect.height / 2]
}
function nearest (event) {
  const [x, y] = local(event)
  let best, threshold = event.pointerType === 'touch' ? 18 : 11
  for (const node of nodes) {
    const dx = (node.x - canvas.clientWidth / 2) * camera.zoom + camera.x - x
    const dy = (node.y - canvas.clientHeight / 2) * camera.zoom + camera.y - y
    const distance = Math.hypot(dx, dy)
    if (distance < threshold) { best = node; threshold = distance }
  }
  return best
}
function navigate (step) {
  if (!nodes.length) return
  const index = (nodes.indexOf(selected) + step + nodes.length) % nodes.length
  preview(nodes[index], camera.zoom > 1)
}

async function init () {
  const response = await fetch('/atlas/posts.json')
  if (!response.ok) throw new Error('Missing article index')
  const data = await response.json()
  groups = data.groups
  posts = data.posts.map((p, id) => ({
    ...p, id, color: groups.indexOf(p.group), month: p.date.slice(0, 7),
    text: fold([p.title, ...p.categories, ...p.tags].join(' '))
  }))
  months = [...new Set(posts.map(n => n.month))].sort()
  for (const name of groups) group.add(new Option(name, name))
  date.max = months.length - 1
  date.value = date.max
  clock = stage(canvas, draw, { playing: false })
  if (!clock) throw new Error('Canvas unavailable')
  find('.atlas-filter').hidden = find('.atlas-spread').hidden = false
  for (const control of [query, group, date, all]) control.addEventListener('input', filter)
  picker.addEventListener('change', () => preview(posts[picker.value], camera.zoom > 1))
  const [minus, plus, reset] = root.querySelectorAll('.chart-controls button')
  minus.onclick = () => zoom(.8)
  plus.onclick = () => zoom(1.25)
  reset.onclick = fit
  canvas.addEventListener('wheel', e => {
    if (e.ctrlKey || e.metaKey || document.activeElement === canvas) {
      e.preventDefault()
      zoom(Math.exp(-e.deltaY * .002), ...local(e))
    }
  }, { passive: false })
  canvas.addEventListener('pointerdown', e => {
    if (e.button !== 0) return
    canvas.setPointerCapture(e.pointerId)
    drag = { x: e.clientX, y: e.clientY, left: camera.x, top: camera.y, moved: false }
  })
  canvas.addEventListener('pointermove', e => {
    if (drag) {
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y
      if (!drag.moved && Math.hypot(dx, dy) < 5) return
      drag.moved = true
      camera.x = drag.left + dx
      camera.y = drag.top + dy
      clock.redraw()
      return
    }
    if (e.pointerType === 'touch') return
    const node = nearest(e)
    canvas.style.cursor = node ? 'pointer' : 'grab'
    if (node && node !== selected && !tag) preview(node)
  })
  canvas.addEventListener('pointerup', e => {
    const node = nearest(e)
    if (drag && !drag.moved && node) {
      if (e.pointerType === 'touch' && node !== selected) preview(node)
      else location.assign(node.url)
    }
    drag = null
  })
  canvas.addEventListener('lostpointercapture', () => { drag = null })
  canvas.addEventListener('keydown', e => {
    if (e.key === 'Enter' && selected) location.assign(selected.url)
    else if (e.key === '+' || e.key === '=') zoom(1.25)
    else if (e.key === '-') zoom(.8)
    else if (e.key === 'Home') fit()
    else if (e.key.startsWith('Arrow')) navigate(['ArrowUp', 'ArrowLeft'].includes(e.key) ? -1 : 1)
    else return
    e.preventDefault()
  })
  filter()
}
init().catch(() => { find('.atlas-key').prepend('星图暂时无法载入。') })
