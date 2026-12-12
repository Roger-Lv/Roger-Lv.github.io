import { stage, inks } from './stage.js'
import { terrain } from './terrain.js'

const field = document.querySelector('.profile-field')
const canvas = field.querySelector('canvas')
const toggle = field.querySelector('button')
const probe = { x: 410, y: 310, force: 0 }
let target
const clock = stage(canvas, ({ ctx, width, height, time, dt, dark }) => {
  const ease = 1 - Math.exp(-dt * 5)
  probe.force += ((target ? 1 : 0) - probe.force) * ease
  if (target) {
    probe.x += (target.x - probe.x) * ease
    probe.y += (target.y - probe.y) * ease
  }
  ctx.scale(width / 900, height / 540)
  terrain(ctx, time, 25, inks(dark), probe.force > .005 ? probe : null, true)
}, { fps: 20, onChange: running => { toggle.textContent = running ? 'Pause' : 'Play' } })
if (clock) {
  const small = matchMedia('(max-width: 960px)')
  const reduced = matchMedia('(prefers-reduced-motion: reduce)')
  let paused = false
  function syncSize () {
    clock.playing = !small.matches && !reduced.matches && !paused
  }
  small.addEventListener('change', syncSize)
  reduced.addEventListener('change', syncSize)
  syncSize()
  toggle.hidden = false
  toggle.addEventListener('click', () => {
    paused = clock.playing
    clock.playing = !paused
  })
  canvas.addEventListener('pointermove', e => {
    target = { x: e.offsetX * 900 / canvas.clientWidth, y: e.offsetY * 540 / canvas.clientHeight }
  })
  canvas.addEventListener('pointerleave', () => { target = null })
}

function fold (items, caption) {
  if (!items.length) return
  const details = document.createElement('details')
  details.className = 'trajectory-notes'
  const summary = document.createElement('summary')
  summary.textContent = caption
  items[0].before(details)
  details.append(summary, ...items)
}

const article = document.querySelector('#article-container')
const entries = []
function register (node, type) {
  const name = node.querySelector(':scope > p:first-child strong')
  const tail = name?.lastChild
  if (tail?.nodeType === Node.TEXT_NODE) {
    const match = tail.textContent.match(/[（(](\d{4}\.\d{2}\s*-\s*(?:\d{4}\.\d{2})?)[）)]$/)
    if (match) {
      const date = document.createElement('span')
      date.className = 'trajectory-date'
      date.textContent = match[1].replace(/\s*-\s*/, ' – ').trim()
      tail.textContent = tail.textContent.slice(0, match.index).trimEnd()
      name.before(date)
    }
  }
  node.classList.add('trajectory-node', type)
  entries.push(node)
}
const education = document.getElementById('2-Education-Experience')?.nextElementSibling
const jobs = document.getElementById('3-Work-Experience')?.nextElementSibling
for (const li of education?.children || []) register(li, 'education')
for (const li of jobs?.children || []) {
  register(li, 'position')
  const list = li.querySelector(':scope > ul')
  if (!list) continue
  const highlights = list.querySelectorAll(':scope > li > p > strong:first-child')
  const caption = highlights.length ? highlights[0].textContent : 'Experience details'
  fold([list], caption)
}
const awards = document.getElementById('4-Awards')?.nextElementSibling
if (awards?.children.length > 3) {
  const others = awards.cloneNode(false)
  awards.after(others)
  others.append(...Array.from(awards.children).slice(3))
  fold([others], 'Earlier awards')
}
for (const heading of article.querySelectorAll(':scope > h3')) {
  register(heading, 'project')
  let node = heading.nextElementSibling
  const contents = []
  while (node && !node.matches('h2,h3,#visitor-map')) {
    contents.push(node)
    node = node.nextElementSibling
  }
  fold(contents.slice(2), 'Project details')
}
function openTarget () {
  let id
  try { id = decodeURIComponent(location.hash.slice(1)) } catch { return }
  const target = document.getElementById(id)
  const parent = target?.closest('details.trajectory-notes')
  if (parent && !parent.open) {
    parent.open = true
    target.scrollIntoView()
  }
}
openTarget()
addEventListener('hashchange', openTarget)

let pending = false
function track () {
  pending = false
  const cursor = innerHeight * .44
  const positions = entries.map(item => item.getBoundingClientRect())
  const current = positions.findLastIndex(rect => rect.top <= cursor)
  entries.forEach((item, i) => {
    const { top, height } = positions[i]
    const progress = Math.max(0, Math.min(1, (cursor - top) / Math.max(1, height)))
    item.style.setProperty('--travel', progress.toFixed(3))
    item.classList.toggle('is-current', i === current)
  })
}
function schedule () {
  if (pending) return
  pending = true
  requestAnimationFrame(track)
}
addEventListener('scroll', schedule, { passive: true })
if (window.ResizeObserver) new ResizeObserver(schedule).observe(article)
track()
