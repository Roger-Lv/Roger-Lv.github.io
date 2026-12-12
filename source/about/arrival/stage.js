// A reversible, temporary projection. No navigation or scroll locking.
const portrait = document.querySelector('.profile-portrait')
const photo = portrait.querySelector('img')
const reduce = matchMedia('(prefers-reduced-motion: reduce)')
const plate = document.createElement('div')
plate.className = 'arrival'
plate.hidden = true
plate.innerHTML = `
  <canvas aria-hidden="true"></canvas>
  <div class="arrival-title" aria-hidden="true">
    <div class="arrival-label"></div>
    <div class="arrival-name"></div>
    <div class="arrival-focus"></div>
  </div>
  <div class="arrival-actions" hidden>
    <button type="button">← Return</button>
    <a>View photo ↗</a>
  </div>`
const canvas = plate.querySelector('canvas')
const title = plate.querySelector('.arrival-title')
const actions = plate.querySelector('.arrival-actions')
actions.querySelector('a').href = portrait.href
for (const [target, original] of [
  ['label', '.profile-label'],
  ['name', '#site-title'],
  ['focus', '.profile-focus'],
]) {
  const text = document.querySelector('.profile-details ' + original)
  if (text)
    title
      .querySelector('.arrival-' + target)
      .append(...Array.from(text.childNodes, (n) => n.cloneNode(true)))
}
document.body.append(plate)

const suffix = new URL(import.meta.url).search
const dwellMs = 600
const revealSeconds = 2.8
const returnSeconds = 1.15
const pointer = [0, 0],
  gaze = [0, 0]
const clamp = (n) => Math.max(0, Math.min(n, 1))
const smooth = (n) => clamp(n) ** 2 * (3 - 2 * clamp(n))
let renderer,
  preparing,
  mode,
  serial = 0,
  last = 0,
  time = 0,
  phase = 0,
  box
let budget = 1600000,
  slow = 0,
  raf = 0,
  touch = false,
  entryScroll = 0
function asset(file) {
  const image = new Image()
  image.fetchPriority = 'low'
  image.src = new URL(file + suffix, import.meta.url).href
  return image.decode().then(() => image)
}
function prepare() {
  return (preparing ||= Promise.all([
    import('./light.js' + suffix),
    import('./features.js' + suffix),
    photo.decode(),
    asset('silicon-portrait.webp'),
    asset('eclipse.webp'),
  ])
    .then(([{ projection }, features, , drawing, city]) => {
      const gl = canvas.getContext('webgl2', {
        alpha: true,
        antialias: false,
        powerPreference: 'low-power',
      })
      if (!gl) throw Error('WebGL 2 unavailable')
      const create = () => projection(gl, [photo, drawing, city], features)
      renderer = create()
      canvas.addEventListener('webglcontextlost', (e) => {
        e.preventDefault()
        renderer = null
        plate.dataset.static = ''
        wake()
      })
      canvas.addEventListener('webglcontextrestored', () => {
        renderer = create()
        delete plate.dataset.static
        resize()
      })
    })
    .catch((error) => {
      plate.dataset.static = ''
      console.warn('Using the static portrait.', error.message)
    }))
}
function resize() {
  if (plate.hidden) return
  box = photo.getBoundingClientRect()
  renderer?.resize(plate.clientWidth, plate.clientHeight, box, budget)
  wake()
}
function wake() {
  if (!raf && !plate.hidden && !document.hidden) raf = requestAnimationFrame(paint)
}
function isStill() {
  return reduce.matches || !renderer || document.documentElement.hasAttribute('data-motion-paused')
}
function paint(now) {
  raf = 0
  if (plate.hidden || document.hidden) return
  const still = isStill()
  const delta = last ? Math.max(0, now - last) : 16
  if (!still && phase === 1 && mode && delta < 15) {
    wake()
    return
  }
  last = now
  const dt = Math.min(0.052, delta * 0.001)
  // Progress is also the reverse playhead. A quick pointer reversal starts
  // exactly where the previous exposure left off.
  phase = still
    ? Number(Boolean(mode))
    : clamp(phase + (mode ? dt / revealSeconds : -dt / returnSeconds))
  if (!phase) {
    retire()
    return
  }
  if (still) {
    time = 0
    gaze.fill(0)
  } else {
    time += dt * 0.78
    for (let i = 0; i < 2; i++) gaze[i] += (pointer[i] - gaze[i]) * (1 - Math.exp(-dt * 4.2))
  }
  if (renderer) {
    if (!still && delta > 48) slow++
    else slow = Math.max(0, slow - 1)
    if (slow > 5 && budget > 610000) {
      budget *= 0.65
      slow = 0
      resize()
    }
    renderer.draw(phase, time, gaze)
  }
  const enter = smooth((phase - 0.48) / 0.36)
  title.style.opacity = String(enter)
  title.style.translate = (enter - 1) * 2 + 'vw 0'
  if (!still) wake()
}
function retire() {
  cancelAnimationFrame(raf)
  raf = last = phase = time = 0
  plate.hidden = true
  actions.hidden = true
  plate.removeAttribute('data-touch')
  document.documentElement.classList.remove('showing-arrival')
}
async function show(reason) {
  const ticket = ++serial
  mode = reason
  entryScroll = window.scrollY
  // Only a new hover or keyboard focus needs a dwell. A tap is deliberate,
  // and a pointer that returns mid-dissolve can resume at the same frame.
  const wait = plate.hidden && reason !== 'touch'
  await Promise.all([prepare(), wait && new Promise((resolve) => setTimeout(resolve, dwellMs))])
  if (ticket !== serial || document.hidden || document.querySelector('dialog[open]')) return
  const tapped = reason === 'touch'
  plate.toggleAttribute('data-touch', tapped)
  actions.hidden = !tapped
  if (plate.hidden) {
    title.style.opacity = '0'
    plate.hidden = false
    document.documentElement.classList.add('showing-arrival')
    if (isStill()) {
      plate.animate?.([{ opacity: 0 }, { opacity: 1 }], {
        duration: reduce.matches ? 240 : 680,
        easing: 'ease-in-out',
      })
    }
  }
  resize()
}
function hide(immediate = false) {
  ++serial
  mode = null
  actions.hidden = true
  plate.removeAttribute('data-touch')
  if (immediate || !phase) retire()
  else wake()
}
function aim(e) {
  const r = box || photo.getBoundingClientRect()
  pointer[0] = clamp((e.clientX - r.left) / r.width) * 2 - 1
  pointer[1] = clamp((e.clientY - r.top) / r.height) * 2 - 1
}
portrait.addEventListener('pointerenter', (e) => {
  if (e.pointerType === 'touch') return
  box = photo.getBoundingClientRect()
  aim(e)
  show('hover')
})
portrait.addEventListener('pointermove', (e) => {
  if (mode === 'hover') aim(e)
})
portrait.addEventListener('pointerleave', () => {
  if (mode === 'hover') hide()
})
portrait.addEventListener('focus', () => {
  if (portrait.matches(':focus-visible') && !touch) {
    pointer.fill(0)
    show('keyboard')
  }
})
portrait.addEventListener('blur', () => {
  if (mode === 'keyboard') hide()
})
portrait.addEventListener('pointerdown', (e) => {
  touch = e.pointerType === 'touch'
})
portrait.addEventListener('pointercancel', () => {
  touch = false
})
portrait.addEventListener(
  'click',
  (e) => {
    if (!touch || !e.detail || e.metaKey || e.ctrlKey) {
      hide(true)
      return
    }
    touch = false
    e.preventDefault()
    e.stopPropagation()
    pointer.fill(0)
    show('touch')
  },
  true,
)
plate.addEventListener('click', (e) => hide(Boolean(e.target.closest('a'))))
document.addEventListener('keydown', (e) => {
  touch = false
  if (e.key === 'Escape' && mode) hide()
  if (e.key === 'Tab' && mode) hide(true)
})
// WebKit can scroll the link into view after focus, during the dwell.
window.addEventListener(
  'scroll',
  () => {
    if (!mode || window.scrollY === entryScroll) return
    if (mode === 'keyboard' && plate.hidden) {
      const rect = portrait.getBoundingClientRect()
      if (rect.top >= 0 && rect.bottom <= window.innerHeight) {
        entryScroll = window.scrollY
        return
      }
    }
    hide(true)
  },
  { passive: true },
)
window.addEventListener('resize', resize)
window.addEventListener('pagehide', () => hide(true))
window.addEventListener('blur', () => {
  if (mode === 'hover') hide(true)
})
document.addEventListener('visibilitychange', () => {
  if (document.hidden) hide(true)
})
reduce.addEventListener('change', wake)
if (!navigator.connection?.saveData) {
  const warm = () => {
    if (!document.hidden && photo.getBoundingClientRect().bottom > 0) prepare()
  }
  if (window.requestIdleCallback) requestIdleCallback(warm, { timeout: 2200 })
  else setTimeout(warm, 900)
}
