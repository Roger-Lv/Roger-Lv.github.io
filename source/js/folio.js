// Keep every real link a normal document navigation. The stack is a reader's
// working set, not a second router. It can be dismissed at any depth.
const $ = (q, root = document) => root.querySelector(q)
const all = (q, root = document) => [...root.querySelectorAll(q)]
const reduced = matchMedia('(prefers-reduced-motion: reduce)')
const root = document.documentElement
const layerIcon =
  '<svg viewBox="0 0 24 24" width="22" height="22" stroke="currentColor" fill="none" stroke-width="1.45" stroke-linejoin="round" aria-hidden="true"><path d="m2 8 10-5 10 5-10 5Z"/><path d="m2 12 10 5 10-5M2 16l10 5 10-5"/></svg>'
const ico = (path) =>
  '<svg viewBox="0 0 24 24" width="20" height="20" stroke="currentColor" fill="none" stroke-width="1.6" aria-hidden="true"><path d="' +
  path +
  '"/></svg>'
const prevIcon = ico('M20 12H4m7-7-7 7 7 7')
const nextIcon = ico('M4 12h16m-7-7 7 7-7 7')
function node(tag, css, text) {
  const element = document.createElement(tag)
  element.className = css
  if (text) element.textContent = text
  return element
}
function button(css, label, html, click) {
  const b = node('button', css)
  b.type = 'button'
  b.setAttribute('aria-label', label)
  b.title = label
  b.innerHTML = html
  b.onclick = click
  return b
}
const normalize = (value) => {
  try {
    return decodeURIComponent(value).normalize('NFC')
  } catch {
    return value
  }
}
const pad = (n) => String(n).padStart(2, '0')
const first = $('.profile-field')
const atlas = $('.knowledge')
const detail = $('#post-info')
const menu = $('#menus')
let data, posts, index
function locate(path) {
  return index.get(normalize(path)) ?? -1
}
function catalogue() {
  return (data ||= fetch('/atlas/posts.json')
    .then((response) => {
      if (!response.ok) throw Error('Article index unavailable')
      return response.json()
    })
    .then((result) => {
      if (!result.posts?.length) throw Error('Empty article index')
      posts = result.posts
      index = new Map(posts.map((p, i) => [normalize(p.url), i]))
      return posts
    })
    .catch((error) => {
      data = null
      throw error
    }))
}
function remember(post) {
  if (!post) return
  try {
    sessionStorage.setItem('folio-place', post.url)
  } catch {}
}
function resume() {
  try {
    return sessionStorage.getItem('folio-place') || ''
  } catch {
    return ''
  }
}
const atlasURL = (post) => '/atlas/?post=' + encodeURIComponent(post.url)
const control = button('folio-key', 'Open article layers', layerIcon + '<span>Layers</span>', () => openStack())
control.setAttribute('aria-haspopup', 'dialog')
menu.prepend(control)
function previewButton(path) {
  return button('folio-open', 'Open article layers', layerIcon + '<span>Layers</span>', () => openStack(path()))
}
for (const link of all(
  'a.article-title,.archive-month li a,.article-sort-item-title,.topic-register a',
)) {
  if (!/^\/20\d\d\//.test(link.pathname)) continue
  const row = link.closest('.recent-post-item,.article-sort-item,li')
  if (!row || $('.folio-open', row)) continue
  const slot = $('.article-meta-wrap,.article-sort-item-info', row) || row
  row.classList.add('has-folio')
  slot.append(previewButton(() => link.pathname))
}
if (detail) {
  const related = node('span', 'folio-meta')
  const link = node('a', 'folio-locate', 'In Atlas ↗')
  link.href = atlasURL({ url: location.pathname })
  related.append(
    previewButton(() => location.pathname),
    link,
  )
  ;($('.post-meta-date', detail) || detail).append(related)
  remember({ url: location.pathname })
}
if (atlas) {
  const title = $('.record-title', atlas)
  const open = previewButton(() => title.pathname)
  $('.record-heading', atlas).append(open)
  new MutationObserver(() => {
    if (reduced.matches || !title.textContent) return
    title.getAnimations().forEach((animation) => animation.cancel())
    title.animate(
      [
        { transform: 'translateY(8px)', opacity: 0.48 },
        { transform: 'none', opacity: 1 },
      ],
      { duration: 220, easing: 'ease-out' },
    )
  }).observe(title, { childList: true })
}

// All views use the same articles and one timeline, including when paused.
// The contour illustration remains available on clients without WebGL 2.
async function city() {
  const [{ buildCity }] = await Promise.all([
    import('./folio-city.js' + new URL(import.meta.url).search),
    catalogue(),
  ])
  const scene = node('section', 'city-view')
  scene.setAttribute('aria-label', 'Archive railway')
  const model = node('div', 'city-stage')
  const canvas = node('canvas', 'city-model')
  canvas.setAttribute('aria-hidden', 'true')
  const caption = node('div', 'city-caption')
  const entry = button(
    'city-entry',
    'Explore article layers',
    layerIcon + '<span>' + posts.length + ' articles</span>',
    () => openStack(),
  )

  const clock = node('div', 'city-clock')
  const month = node('span', 'city-month')
  const year = node('span', 'city-year')
  const hand = node('span', 'city-hand')
  const stamp = new Intl.DateTimeFormat('en-US', { month: 'short', timeZone: 'UTC' })
  let active = 0,
    passing = 0,
    pinned = -1,
    paused = reduced.matches
  const station = button('city-station', 'Open the current article', '', () => openStack(posts[passing].url))
  station.append(month, year)
  clock.append(hand, station)
  clock.hidden = true
  const label = button('city-coordinate', 'Open article', '', () => {
    if (pinned >= 0) openStack(posts[pinned].url)
  })
  const date = node('span', 'city-date')
  const title = node('span', 'city-title')
  label.append(date, title)
  label.hidden = true

  const timeline = node('div', 'city-timeline')
  const range = node('input', 'city-rail')
  range.type = 'range'
  range.min = 0
  range.max = posts.length - 1
  range.setAttribute('aria-label', 'Choose an article by publication date')
  range.title = 'Drag to explore articles by date'
  for (const [id, post] of posts.entries()) {
    if (!id || post.date.slice(0, 7) === posts[id - 1].date.slice(0, 7)) continue
    const mark = node('i', 'city-tick')
    mark.style.left = (id / posts.length) * 100 + '%'
    timeline.append(mark)
  }
  timeline.append(range)
  const modes = node('div', 'city-shots')
  function setShot(i) {
    controls.forEach((b, j) => b.setAttribute('aria-pressed', String(i === j)))
    renderer.shot(i)
  }
  const views = [
    ['Loop', 'Trace the infinite loop', 'M12 12C8 5 2 5 2 12s6 7 10 0 10-7 10 0-6 7-10 0Z'],
    ['Coil', 'Climb the archive spiral', 'M4 7c-3-6 16-6 16-1S4 9 4 13s16 2 16-2S4 13 4 18c0 4 16 4 16-1'],
    ['Dial', 'Browse the time dial', 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 5v7l5 2'],
  ]
  const controls = views.map(([name, hint, path], i) =>
    button('city-step', hint, ico(path) + name, () => {
      active = i
      setShot(i)
    }),
  )
  modes.append(...controls)
  function transport() {
    toggle.innerHTML = paused ? ico('M7 4v16l12-8Z') : ico('M8 5v14M16 5v14')
    toggle.title = paused ? 'Play' : 'Pause'
    toggle.setAttribute('aria-label', toggle.title)
    if (!paused) pinned = -1
    renderer.pause(paused)
    showArticle(-1)
  }
  const toggle = button('city-pause', 'Pause', '', () => {
    paused = !paused
    transport()
  })

  function showArticle(hover, above = false) {
    const id = hover < 0 ? pinned : hover
    label.hidden = id < 0
    canvas.style.cursor = hover < 0 ? 'grab' : 'pointer'
    if (id < 0) return
    const post = posts[id]
    label.classList.toggle('above', above)
    date.textContent = post.date
    title.textContent = post.title
    // A hover is only a preview. A date chosen on the rail stays clickable.
    label.disabled = hover >= 0
    label.setAttribute('aria-label', 'Open ' + post.title)
  }
  function pass(id) {
    passing = id
    const post = posts[id]
    if (range.valueAsNumber !== id) range.value = id
    range.setAttribute('aria-valuetext', post.date + ' ' + post.title)
    if (year.textContent !== post.date.slice(0, 4)) year.textContent = post.date.slice(0, 4)
    const text = stamp.format(new Date(post.date))
    if (month.textContent !== text) month.textContent = text
  }

  const renderer = buildCity(
    canvas,
    posts,
    showArticle,
    (id) => openStack(posts[id].url),
    pass,
    (angle) => {
      if (clock.hidden !== (angle === null)) clock.hidden = angle === null
      if (angle !== null) hand.style.transform = 'rotate(' + angle + 'rad)'
    },
  )
  if (!renderer) {
    root.classList.add('folio-fallback')
    return
  }
  range.oninput = () => {
    pinned = range.valueAsNumber
    if (!paused) {
      paused = true
      transport()
    }
    renderer.seek(pinned)
    showArticle(-1)
    pass(pinned)
  }
  range.onkeydown = (event) => {
    if (event.key === 'Enter') openStack(posts[range.valueAsNumber].url)
  }
  function holdStation() {
    renderer.hold(station.matches(':hover, :focus-visible') || range.matches(':focus-visible'))
  }
  for (const e of ['focus', 'blur', 'pointerenter', 'pointerleave']) {
    station.addEventListener(e, holdStation)
    range.addEventListener(e, holdStation)
  }
  caption.append(entry, modes, toggle)
  model.append(canvas, clock, label)
  scene.append(model, timeline, caption)
  first.after(scene)
  root.classList.add('has-city')
  setShot(0)
  transport()
  reduced.addEventListener('change', () => {
    paused = reduced.matches
    transport()
  })
  for (const link of all('.profile-contact a[href^="/"],#nav a[href="/atlas/"],#nav .group')) {
    const shot = link.pathname === '/atlas/' ? 2 : 1
    link.addEventListener('pointerenter', () => {
      if (!paused) setShot(shot)
    })
    link.addEventListener('pointerleave', () => setShot(active))
    link.addEventListener('focus', () => {
      if (!paused) setShot(shot)
    })
    link.addEventListener('blur', () => setShot(active))
  }
}
if (first) city().catch(() => root.classList.add('folio-fallback'))

// A seven-sheet window is sufficient even for a very long catalogue.
// Preserve the inner three pairs when stepping so the sheets keep their motion.
let desk,
  track,
  range,
  place,
  back,
  serial,
  current = 0,
  trail = [],
  grip,
  leaving = false,
  swiped = false
const cycle = (i) => ((i % posts.length) + posts.length) % posts.length
const images = {
  'AI Infrastructure': ['accelerator-bench', 'checkpoint-path', 'collective-ring', 'memory-transfer'],
  'Cloud Native': ['workload-crane', 'control-imprint', 'network-relay'],
  'AI Agents': ['agent-feedback', 'agent-runtime', 'document-to-graph'],
  'Language Models': ['attention-fan', 'context-bellows', 'model-pipeline', 'gradient-steps'],
  Systems: ['request-manifold', 'replicated-log', 'kernel-rings', 'flow-patchboard'],
  Other: ['notebook-press', 'calendar-disc', 'paired-examples'],
}
function plateURL(p, i) {
  const names = images[p.group] || images.Other
  return '/img/illustrations/' + names[i % names.length] + '-small.webp'
}
function initialise() {
  desk = node('dialog', 'folio-desk')
  desk.setAttribute('aria-label', 'Article layers')
  desk.innerHTML =
    '<div class="folio-overline"><div class="folio-depth"></div><span class="folio-position" aria-live="polite"></span></div><div class="folio-track"></div><div class="folio-transport"><div class="folio-scale"><input type="range" min="0" step="1" aria-label="Choose an article by date"></div></div>'
  document.body.append(desk)
  track = $('.folio-track', desk)
  place = $('.folio-position', desk)
  const head = $('.folio-overline', desk)
  back = button('folio-back', 'Return to the previous layer', prevIcon + ' Back', () => show(trail.pop(), 'back'))
  const close = button('folio-close', 'Close layers', ico('M5 5l14 14M5 19 19 5'), dismiss)
  head.prepend(back)
  head.append(close)
  const footer = $('.folio-transport', desk)
  footer.prepend(button('folio-prev', 'Newer article', prevIcon, () => show(current - 1)))
  footer.append(button('folio-next', 'Older article', nextIcon, () => show(current + 1)))
  range = $('input', desk)
  range.max = posts.length - 1
  const bars = document.createDocumentFragment()
  const bins = Math.min(140, posts.length)
  for (let i = 0; i < bins; i++) {
    const mark = node('i', '')
    const sample = posts.slice(
      Math.floor((i * posts.length) / bins),
      Math.floor(((i + 1) * posts.length) / bins),
    )
    const weight = sample.reduce((a, p) => a + p.tags.length, 0) / sample.length
    mark.style.height = Math.min(34, 5 + weight * 3.6) + 'px'
    bars.append(mark)
  }
  range.before(bars)
  range.oninput = () => {
    cancelAnimationFrame(serial)
    serial = requestAnimationFrame(() => show(Number(range.value), 'scrub'))
  }
  desk.oncancel = (e) => {
    e.preventDefault()
    dismiss()
  }
  desk.onclick = (e) => {
    if (!swiped && (e.target === desk || e.target === track)) dismiss()
  }
  desk.onpointerdown = () => {
    swiped = false
  }
  desk.onkeydown = (e) => {
    if (e.target === range || e.altKey || e.ctrlKey || e.metaKey) return
    const key = e.key
    if (key === 'ArrowLeft' || key === 'ArrowRight') {
      e.preventDefault()
      show(current + (key === 'ArrowLeft' ? -1 : 1))
    }
    if (key === 'Backspace' && trail.length) {
      e.preventDefault()
      show(trail.pop(), 'back')
    }
  }
  track.onpointerdown = (e) => {
    if (e.button !== 0 || !e.isPrimary || e.target.closest('button,a')) return
    grip = { x: e.clientX, y: e.clientY, time: e.timeStamp }
  }
  track.onpointermove = (e) => {
    if (!grip || !e.isPrimary) return
    const dx = e.clientX - grip.x,
      dy = e.clientY - grip.y
    if (Math.abs(dy) > 12 && Math.abs(dx) < Math.abs(dy) && !grip.active) {
      grip = null
      return
    }
    if (Math.abs(dx) < 8 && !grip.active) return
    if (!grip.active) track.setPointerCapture(e.pointerId)
    grip.active = true
    track.classList.add('in-hand')
    track.style.setProperty('--drag', Math.max(-140, Math.min(140, dx * 0.54)) + 'px')
  }
  function release(e) {
    if (!grip) return
    const old = grip
    grip = null
    track.classList.remove('in-hand')
    track.style.removeProperty('--drag')
    if (e.type !== 'pointerup' || !old.active) return
    swiped = true
    const dx = e.clientX - old.x
    if (Math.abs(dx) > 50 || Math.abs(dx) / Math.max(1, e.timeStamp - old.time) > 0.5)
      show(current + (dx < 0 ? 1 : -1))
  }
  track.onpointerup = track.onpointercancel = release
  track.onlostpointercapture = (e) => {
    if (e.target === track) release(e)
  }
}
function makeSheet(id) {
  const p = posts[id]
  const sheet = node('article', 'folio-sheet')
  sheet.dataset.page = id
  const jump = button('folio-pick', p.title, '', (e) => {
    e.stopPropagation()
    show(id)
  })
  const corner = node('div', 'folio-folio')
  corner.append(node('span', '', p.group), node('time', '', p.date))
  const body = node('div', 'folio-body')
  const drawing = node('img', 'folio-art')
  drawing.alt = ''
  drawing.draggable = false
  drawing.src = plateURL(p, id)
  const copy = node('div', 'folio-copy')
  const title = node('a', 'folio-title', p.title)
  title.href = p.url
  copy.append(title, node('p', 'folio-abstract', p.summary))
  const tags = node('div', 'folio-tags')
  for (const text of p.tags.slice(0, 3)) tags.append(node('span', '', '#' + text))
  copy.append(tags)
  body.append(copy, drawing)
  const foot = node('div', 'folio-links')
  const read = node('a', 'folio-read', 'Read article')
  read.href = p.url
  read.insertAdjacentHTML('beforeend', nextIcon)
  const atlas = node('a', 'folio-map', 'In Atlas ↗')
  atlas.href = atlasURL(p)
  foot.append(read, atlas)
  sheet.append(corner, body, node('div', 'folio-threads'), foot, jump)
  return sheet
}
function relations(sheet, id) {
  const p = posts[id]
  const linked = $('.folio-threads', sheet)
  linked.replaceChildren()
  const shared = posts
    .map((other, i) => ({
      i,
      other,
      tags: i === id ? [] : other.tags.filter((tag) => p.tags.includes(tag)),
    }))
    .filter((x) => x.tags.length && !trail.includes(x.i))
    .sort((a, b) => b.tags.length - a.tags.length)
    .slice(0, 2)
  for (const { i, other, tags } of shared) {
    const jump = node('button', 'folio-follow')
    jump.type = 'button'
    jump.title = 'Shared tags · ' + tags.join(' / ')
    jump.append(node('small', '', tags[0]), node('span', '', other.title))
    jump.insertAdjacentHTML('beforeend', ico('M6 6h12v12M5 19 18 6'))
    jump.onclick = () => {
      trail.push(current)
      show(i, 'deeper')
    }
    linked.append(jump)
  }
}
function show(to, travel = 'slide') {
  if (!Number.isInteger(to)) return
  const from = current
  current = cycle(to)
  const p = posts[current]
  const focus = track.contains(document.activeElement)
  back.hidden = trail.length === 0
  $('.folio-depth', desk).textContent = 'Layer ' + pad(trail.length + 1)
  place.textContent = String(current + 1).padStart(3, '0') + ' / ' + posts.length
  range.value = current
  range.setAttribute('aria-valuetext', p.date + ' ' + p.title)
  range.parentElement.style.setProperty(
    '--point',
    (current * 100) / Math.max(1, posts.length - 1) + '%',
  )
  const sheets = new Map(all('.folio-sheet', track).map((el) => [Number(el.dataset.page), el]))
  const kept = new Set()
  for (const k of [0, -1, 1, -2, 2, -3, 3]) {
    const id = cycle(current + k)
    if (kept.has(id)) continue
    kept.add(id)
    const leaf = sheets.get(id) || makeSheet(id)
    const near = id === current
    const spot = $('.folio-pick', leaf)
    spot.hidden = near
    spot.tabIndex = -1
    for (const panel of leaf.children) if (panel !== spot) panel.inert = !near
    leaf.dataset.distance = Math.abs(k)
    leaf.style.setProperty('--side', Math.sign(k))
    if (near) relations(leaf, id)
    if (!leaf.isConnected) track.append(leaf)
  }
  for (const [id, leaf] of sheets) if (!kept.has(id)) leaf.remove()
  const front = $('[data-distance="0"]', track)
  front.scrollTop = 0
  if (focus || (document.activeElement === back && back.hidden))
    $('.folio-title', front).focus({ preventScroll: true })
  if (!reduced.matches && travel !== 'scrub' && from !== current) {
    // Match cut between the far page and the near one. The heading settles
    // before its annotation, which never drifts during reading.
    const dive = travel === 'deeper' || travel === 'back'
    const dir = to > from ? 1 : -1
    const start = dive
      ? travel === 'deeper'
        ? 'translateZ(-540px) rotateX(-25deg)'
        : 'translateZ(290px) rotateX(16deg)'
      : 'translateX(' + dir * 30 + 'px)'
    $('.folio-body', front).animate(
      [
        { transform: 'perspective(1050px) ' + start, opacity: 0.24 },
        { transform: 'none', opacity: 1 },
      ],
      { duration: dive ? 540 : 340, easing: 'cubic-bezier(.15,.78,.16,1)' },
    )
  }
  remember(p)
}
async function openStack(path, fromHistory = false) {
  try {
    await catalogue()
  } catch {
    if (!fromHistory) location.assign(path || '/articles/')
    return
  }
  if (!desk) initialise()
  if (desk.open) return
  const id = locate(path || $('.record-title')?.pathname || (detail ? location.pathname : resume()))
  trail = []
  if (fromHistory) {
    trail = (history.state?.folioTrail || []).map(locate).filter((id) => id >= 0)
  }
  leaving = false
  const trigger = document.activeElement?.getBoundingClientRect()
  desk.style.setProperty(
    '--from',
    trigger?.width && trigger.width < innerWidth * 0.95
      ? ((trigger.x + trigger.width / 2) / innerWidth - 0.5) * 32 + 'vw'
      : '0vw',
  )
  desk.classList.remove('closing')
  desk.showModal()
  show(Math.max(0, id), 'scrub')
  $('.folio-close', desk).focus({ preventScroll: true })
}
function dismiss() {
  if (leaving) return
  leaving = true
  cancelAnimationFrame(serial)
  desk.classList.add('closing')
  const finish = () => {
    desk.close()
    desk.classList.remove('closing')
    if (history.state?.folioPage)
      history.replaceState({ ...history.state, folioPage: null, folioTrail: [] }, '')
  }
  if (reduced.matches) finish()
  else setTimeout(finish, 245)
}
// Return to precisely the same sheet after reading, including a BFCache miss.
document.addEventListener('click', (e) => {
  const link = e.target.closest('a[href]')
  if (
    !link ||
    e.defaultPrevented ||
    e.metaKey ||
    e.ctrlKey ||
    e.shiftKey ||
    e.altKey ||
    link.target ||
    link.origin !== location.origin
  )
    return
  if (link.closest('.folio-sheet'))
    history.replaceState(
      { ...history.state, folioPage: posts[current].url, folioTrail: trail.map((i) => posts[i].url) },
      '',
    )
  if (/^\/20\d\d\//.test(link.pathname)) remember({ url: link.pathname })
})
addEventListener('pageshow', (e) => {
  if (
    !e.persisted &&
    history.state?.folioPage &&
    performance.getEntriesByType('navigation')[0]?.type === 'back_forward'
  )
    openStack(history.state.folioPage, true)
})

// Let both documents agree about direction before the first paint.
// For history traversals the former foreground goes back through its own cut.
addEventListener('pagereveal', (event) => {
  if (!event.viewTransition || reduced.matches) return
  const activation = window.navigation?.activation
  const reverse = activation?.from && activation.entry?.index < activation.from.index
  root.classList.toggle('folio-return', Boolean(reverse))
  event.viewTransition.finished.then(() => root.classList.remove('folio-return'))
})
addEventListener('pageswap', (event) => {
  if (!event.viewTransition || reduced.matches) return
  // Don't assign a duplicate named title to a sheet above the post index.
  if (!desk?.open || detail) return
  const link = $('[data-distance="0"] .folio-title', desk)
  if (
    !link ||
    !event.activation?.entry?.url ||
    link.pathname !== new URL(event.activation.entry.url).pathname
  )
    return
  document
    .querySelectorAll('[style*="edition-title"]')
    .forEach((a) => (a.style.viewTransitionName = ''))
  link.style.viewTransitionName = 'edition-title'
  event.viewTransition.finished.then(() => (link.style.viewTransitionName = ''))
})

// The search dialog has its own lifecycle. Reveal its real results in the
// same stack, without changing search's native links or keyboard handling.
const results = $('#local-search-results')
if (results) {
  new MutationObserver(() => {
    for (const item of all('.local-search-hit-item', results)) {
      const link = $('a[href]', item)
      if (!link || !/^\/20\d\d\//.test(link.pathname) || $('.folio-open', item)) continue
      item.append(previewButton(() => link.pathname))
    }
  }).observe(results, { childList: true })
}
