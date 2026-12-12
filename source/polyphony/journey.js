// Each floor occupies exactly one viewport in the document. Native scroll is the clock.
const $ = (s) => document.querySelector(s)
const all = (s) => [...document.querySelectorAll(s)]
const root = document.documentElement
const scenes = all('.scene'),
  frames = all('.filmstrip button'),
  deck = $('.scenes')
const reduced = matchMedia('(prefers-reduced-motion: reduce)')
const play = $('.motion'),
  descend = $('.descend')
const clamp = (v, max = 1) => Math.max(0, Math.min(max, v))
let floor = -1,
  height,
  pending,
  folding,
  playing = !reduced.matches,
  portrait
let active = true,
  plates = false,
  catalogue
function scrollToFloor(i) {
  if (folding) scrollTo({ top: i * height, behavior: playing ? 'smooth' : 'instant' })
  else scenes[i].scrollIntoView()
}
function drawDeck() {
  pending = false
  const pos = folding ? clamp(scrollY / height, 3) : 0
  const current = Math.round(pos)
  if (!catalogue && (!folding || pos > 0.08)) {
    catalogue = connect().catch(() => {
      $('.signal-links').hidden = true
    })
  }
  if (!plates && (!folding || pos > 0.14)) {
    for (const image of all('[data-plate]')) image.src = image.dataset.plate
    plates = true
  }
  if (!portrait && (!folding || pos > 1.8)) {
    portrait = import('./loom.js' + new URL(import.meta.url).search).catch(() => {})
  }
  if (current !== floor) {
    floor = current
    $('.index-digit').textContent = '0' + (floor + 1)
    $('.descend span').textContent = floor === 3 ? 'Top' : 'Scroll'
    descend.classList.toggle('up', floor === 3)
    for (const [i, frame] of frames.entries())
      frame.setAttribute('aria-current', String(i === floor))
    resonate()
  }
  for (const [i, scene] of scenes.entries()) {
    scene.inert = folding && i !== floor
    if (!folding) {
      scene.removeAttribute('style')
      continue
    }
    const d = (playing ? pos : floor) - i
    scene.style.visibility = Math.abs(d) >= 1 ? 'hidden' : 'visible'
    if (Math.abs(d) >= 1) continue
    scene.style.zIndex = 4 - i
    // Fold the near plane overhead. The far plane rises out of the vanishing point.
    // Ease into the reading position without snapping or eating a wheel notch.
    const k = clamp((Math.abs(d) - 0.06) / 0.88),
      t = k * k * (3 - 2 * k)
    scene.style.transform =
      d > 0
        ? 'translateY(' + -22 * t * t + '%) rotateX(' + -89 * t + 'deg)'
        : 'translateY(' +
          22 * t +
          '%) translateZ(' +
          -0.42 * height * t +
          'px) rotateX(' +
          16 * t +
          'deg)'
    scene.style.setProperty('--shade', t * 0.5)
  }
  const visible = !folding ? scrollY < scenes[0].offsetHeight : pos < 1
  if (active !== visible) {
    active = visible
    wake()
  }
}
function resize() {
  folding = innerHeight >= 590 && innerWidth >= 320
  root.classList.toggle('folding', folding)
  $('.hud').hidden = false
  height = deck.offsetHeight
  resizeSky()
  drawDeck()
}
addEventListener(
  'scroll',
  () => {
    if (!pending) pending = requestAnimationFrame(drawDeck)
  },
  { passive: true },
)
frames.forEach((btn, i) => (btn.onclick = () => scrollToFloor(i)))
descend.onclick = () => scrollToFloor((floor + 1) % 4)
function motion(on) {
  playing = on
  play.dataset.paused = String(!playing)
  play.setAttribute('aria-label', playing ? '暂停动画' : '播放动画')
  dispatchEvent(new Event('eclipse-motion'))
  drawDeck()
  wake()
}
play.onclick = () => motion(!playing)
reduced.onchange = () => motion(!reduced.matches)

// One orbital harmonic per plane. No audio context exists before an explicit click.
const sound = $('.sound')
let context,
  gain,
  tones = []
function resonate() {
  if (!context) return
  const time = context.currentTime
  const audible = sound.getAttribute('aria-pressed') === 'true' && !document.hidden
  gain.gain.setTargetAtTime(audible ? 0.035 : 0, time, 0.18)
  tones.forEach((node, i) =>
    node.frequency.setTargetAtTime(
      [55, 65.406, 82.407, 73.416][floor] *
        [1, 2.002, 3.01, 4.995][i] *
        (floor === 2 && i === 3 ? 1 + Number($('#weave').dataset.phase || 0) * 0.5 : 1),
      time,
      0.38,
    ),
  )
}
if (!window.AudioContext) sound.hidden = true
sound.onclick = async () => {
  if (!context) {
    context = new AudioContext()
    gain = context.createGain()
    gain.gain.value = 0
    gain.connect(context.destination)
    for (let i = 0; i < 4; i++) {
      const node = context.createOscillator(),
        amp = context.createGain()
      amp.gain.value = [1, 0.66, 0.34, 0.13][i]
      node.connect(amp).connect(gain)
      node.start()
      tones.push(node)
    }
  }
  await context.resume()
  const enabled = sound.getAttribute('aria-pressed') === 'false'
  sound.setAttribute('aria-pressed', String(enabled))
  $('.sound span').textContent = enabled ? 'Sound on' : 'Sound off'
  resonate()
}
addEventListener('pagehide', () => context?.suspend())
addEventListener('pageshow', () => {
  if (context && sound.getAttribute('aria-pressed') === 'true') context.resume()
  drawDeck()
})

// Solar prominences follow the disc in the two separately composed plates.
const sky = $('#horizon'),
  ctx = sky.getContext('2d'),
  hero = $('.threshold')
let w,
  h,
  x,
  y,
  r,
  id,
  last = 0,
  time = 0,
  target = 0,
  tilt = 0
function resizeSky() {
  w = sky.clientWidth
  h = sky.clientHeight
  const scale = Math.min(1.5, devicePixelRatio, 1800 / w)
  sky.width = Math.round(w * scale)
  sky.height = Math.round(h * scale)
  if (!ctx) return
  ctx.setTransform(scale, 0, 0, scale, 0, 0)
  const vertical = matchMedia('(max-aspect-ratio:4/5)').matches
  const ratio = vertical ? 899 / 1750 : 1672 / 941
  const width = matchMedia('(min-aspect-ratio:21/10)').matches
    ? Math.min(w, h * ratio)
    : Math.max(w, h * ratio)
  const dh = width / ratio
  x = w * 0.5
  r = width * (vertical ? 0.335 : 0.149)
  y = (h - dh) * (vertical ? 0.35 : 0.06) + dh * 0.313
  wake()
}
function wake() {
  if (!id) id = requestAnimationFrame(shine)
}
function shine(now) {
  id = 0
  if (!ctx || !active || document.hidden || $('dialog[open]')) return
  if (playing) wake()
  if (now - last < 32 && playing) return
  if (playing) {
    time += Math.min(64, now - last) / 1000
    tilt += (target - tilt) * 0.075
  }
  last = now
  ctx.clearRect(0, 0, w, h)
  ctx.save()
  ctx.translate(x, y)
  const ice = root.dataset.theme === 'light'
  const tint = ice ? '121,182,255' : '255,113,29'
  // A slowly travelling focus, with several discontinuous filaments at different radii.
  const phase = Math.sin(0.38 * time) * 0.45 + tilt * 0.72
  const a = phase - Math.PI / 2
  ctx.rotate(a)
  const glow = ctx.createRadialGradient(r, 0, 0, r, 0, r * 0.49)
  glow.addColorStop(0, 'rgba(' + tint + ',.56)')
  glow.addColorStop(0.27, 'rgba(' + tint + ',.15)')
  glow.addColorStop(1, 'rgba(' + tint + ',0)')
  ctx.fillStyle = glow
  ctx.fillRect(0.5 * r, -0.5 * r, r, r)
  for (let j = 0; j < 22; j++) {
    const t = time * (1 + (j % 4)) * 0.05 + j * 6.163
    const rr = r * (1.013 + 0.004 * j + 0.008 * Math.sin(t * 5))
    const p = 0.62 * Math.sin(t)
    ctx.strokeStyle = 'rgba(' + tint + ',' + (0.05 + 0.23 * (1 - j / 22)) + ')'
    ctx.lineWidth = j % 5 === 0 ? 1 : 0.55
    ctx.beginPath()
    ctx.arc(0, 0, rr, p, p + 0.12 + 0.11 * Math.cos(t * 7))
    ctx.stroke()
  }
  ctx.restore()
}
hero.onpointermove = (e) => (target = e.clientX / w - 0.5)
hero.onpointerleave = () => (target = 0)
new MutationObserver(wake).observe(root, { attributes: true, attributeFilter: ['data-theme'] })
for (const dialog of all('dialog'))
  new MutationObserver(wake).observe(dialog, { attributes: true, attributeFilter: ['open'] })
document.addEventListener('visibilitychange', () => {
  wake()
  resonate()
})
addEventListener('resize', resize)
// One sample per article. Scrub the catalogue by horizontal position, newest at left.
const tape = $('.tape'),
  title = $('.pick-title'),
  map = $('.pick-map'),
  leaves = all('.leaf')
async function connect() {
  const { posts } = await fetch('/atlas/posts.json').then((r) => r.json())
  const norm = (s) => decodeURIComponent(s).normalize('NFC')
  const find = (url) => posts.findIndex((p) => norm(p.url) === norm(url))
  let n = 0
  const fragment = document.createDocumentFragment()
  for (const p of posts) {
    const bar = document.createElement('i')
    bar.style.height = 10 + Math.min(48, p.tags.length * 5 + p.title.length * 0.36) + 'px'
    fragment.append(bar)
  }
  tape.append(fragment)
  function select(i) {
    n = (i + posts.length) % posts.length
    const p = posts[n]
    const phase = n / Math.max(1, posts.length - 1)
    tape.style.setProperty('--at', phase * 100 + '%')
    $('#weave').dataset.phase = phase
    resonate()
    tape.setAttribute('aria-valuenow', n + 1)
    tape.setAttribute('aria-valuetext', p.date + ' ' + p.title)
    title.href = p.url
    title.textContent = p.title
    map.href = '/atlas/?post=' + encodeURIComponent(p.url)
    for (const leaf of leaves)
      leaf.toggleAttribute('data-selected', norm(leaf.dataset.article) === norm(p.url))
    try {
      sessionStorage.setItem('selected-post', p.url)
    } catch {}
  }
  function restore() {
    try {
      select(Math.max(0, find(sessionStorage.getItem('selected-post') || '')))
    } catch {
      select(0)
    }
  }
  restore()
  addEventListener('pageshow', restore)
  for (const leaf of leaves)
    leaf.onpointerenter = leaf.onfocus = () => select(find(leaf.dataset.article))
  $('.prev').onclick = () => select(n - 1)
  $('.forward').onclick = () => select(n + 1)
  function move(e) {
    const box = tape.getBoundingClientRect()
    select(Math.round(clamp((e.clientX - box.left) / box.width) * (posts.length - 1)))
  }
  tape.onpointerdown = (e) => {
    tape.setPointerCapture(e.pointerId)
    move(e)
  }
  tape.onpointermove = (e) => {
    if (tape.hasPointerCapture(e.pointerId)) move(e)
  }
  tape.onkeydown = (e) => {
    if (e.key === 'Enter') title.click()
    const next = {
      Home: 0,
      End: posts.length - 1,
      ArrowLeft: n - 1,
      ArrowRight: n + 1,
      ArrowUp: n + 1,
      ArrowDown: n - 1,
    }[e.key]
    if (next !== undefined) {
      e.preventDefault()
      select(next)
    }
  }
}

resize()
motion(playing)
const anchor = ['#arrival', '#writing', '#network', '#profile'].indexOf(location.hash)
if (anchor > 0) scrollToFloor(anchor)
