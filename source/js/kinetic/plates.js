// The poster is frame zero of the same Cycles sequence. No second drawing layer.
const reduced = matchMedia('(prefers-reduced-motion: reduce)')
const captions = {
  gpu: 'The copper markers show which processors are in use. Follow the transfer across the short buses between them.',
  cloud: 'The controller requests three replicas. When the middle one fails, the controller restores the missing replica.',
  agents: 'The outer branches send results back to the center. Each new round divides a task into four branches, then three smaller tasks per branch.',
  tokens: 'Six vectors contribute to the gold output. The width of each line shows its attention weight. Each output component uses the same set of weights.'
}
const studies = []
const heading = document.querySelector('.topic-atlas .index-heading')
const dialog = document.createElement('dialog')
const observe = window.IntersectionObserver && new IntersectionObserver(changes => {
  for (const { target, isIntersecting } of changes) {
    if (!isIntersecting) target.pause()
  }
})

function play (video) {
  if (document.hidden) return
  video.play().catch(() => { if (video.paused) video.classList.remove('show-frame') })
}

for (const link of document.querySelectorAll('.topic-entry')) {
  const picture = link.querySelector('picture')
  const img = picture?.querySelector('img')
  const key = img?.src.match(/\/kinetic\/(\w+)-small\.webp$/)?.[1]
  if (!captions[key]) continue
  const film = img.src.replace('-small.webp', '.mp4')
  const video = document.createElement('video')
  video.playsInline = video.muted = true
  video.preload = 'none'
  video.setAttribute('aria-hidden', 'true')
  video.disablePictureInPicture = true
  picture.after(video)
  studies.push({ key, film, video, link, title: link.querySelector('span').textContent })
  observe?.observe(video)
  let timer
  function stop () {
    clearTimeout(timer)
    video.pause()
    video.classList.remove('show-frame')
  }
  function start () {
    if (reduced.matches || document.hidden || dialog.open || navigator.connection?.saveData) return
    clearTimeout(timer)
    // Skip incidental crossings on the way to the list.
    timer = setTimeout(() => {
      if (!link.matches(':hover,:focus-visible') || dialog.open || reduced.matches) return
      if (!video.src) video.src = film
      if (video.paused) {
        video.currentTime = 0
        play(video)
      }
    }, 110)
  }
  function leave () { if (!link.matches(':hover,:focus-visible')) stop() }
  video.addEventListener('playing', () => {
    if (link.matches(':hover,:focus-visible') && !dialog.open) video.classList.add('show-frame')
    else stop()
  })
  video.addEventListener('pause', () => video.classList.remove('show-frame'))
  video.addEventListener('error', stop)
  link.addEventListener('pointerenter', e => { if (e.pointerType !== 'touch') start() })
  link.addEventListener('pointerleave', leave)
  link.addEventListener('focus', start)
  link.addEventListener('blur', leave)
  reduced.addEventListener('change', stop)
}
function pauseStudies () {
  for (const item of studies) item.video.pause()
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) return
  pauseStudies()
  dialog.querySelector('video')?.pause()
})

if (studies.length && dialog.showModal && studies[0].video.canPlayType('video/mp4')) {
  const opener = document.createElement('button')
  opener.className = 'view-plates'
  opener.textContent = 'View plates'
  opener.setAttribute('aria-haspopup', 'dialog')
  heading.querySelector('a').before(opener)
  dialog.className = 'plate-view'
  dialog.setAttribute('aria-labelledby', 'plate-title')
  dialog.innerHTML = `<header><small></small><h2 id="plate-title"></h2>
    <button type="button" aria-label="Close" data-close>×</button></header>
    <video playsinline muted preload="metadata" aria-describedby="plate-caption"></video>
    <div class="plate-transport">
      <button data-toggle>Play</button>
      <input type="range" aria-label="Playback position" min="0" max="4" step="0.04" value="0">
      <small aria-hidden="true">0.0 / 4 s</small>
    </div>
    <p id="plate-caption"></p><footer><button data-prev aria-label="Previous plate">←</button>
    <a></a><button data-next aria-label="Next plate">→</button></footer>`
  document.body.append(dialog)
  let index = 0
  const player = dialog.querySelector('video')
  const read = dialog.querySelector('a')
  const toggle = dialog.querySelector('[data-toggle]')
  const scrub = dialog.querySelector('input')
  const elapsed = dialog.querySelector('.plate-transport small')
  let frame = 0
  function update () {
    const time = player.currentTime || 0
    scrub.value = time
    elapsed.textContent = time.toFixed(1) + ' / 4 s'
    scrub.setAttribute('aria-valuetext', time.toFixed(1) + ' seconds')
    if (!player.paused && !player.ended && dialog.open) frame = requestAnimationFrame(update)
  }
  function transport () {
    cancelAnimationFrame(frame)
    toggle.textContent = player.ended ? 'Replay' : player.paused ? 'Play' : 'Pause'
    update()
  }
  for (const event of ['play','pause','ended','loadedmetadata']) player.addEventListener(event, transport)
  toggle.onclick = () => player.paused ? play(player) : player.pause()
  scrub.oninput = () => {
    const value = Number(scrub.value)
    player.pause()
    player.currentTime = value
    transport()
  }
  player.onclick = () => toggle.click()
  player.onerror = () => {
    if (!dialog.open) return
    toggle.textContent = 'Unavailable'
    toggle.disabled = scrub.disabled = true
  }
  function select (i) {
    index = (i + studies.length) % studies.length
    const { key, title, film, link } = studies[index]
    player.pause()
    dialog.querySelector('small').textContent = String(index + 1).padStart(2, '0') + ' / 0' + studies.length
    dialog.querySelector('h2').textContent = title
    dialog.querySelector('p').textContent = captions[key]
    player.setAttribute('aria-label', title)
    read.textContent = 'Browse articles ↗'
    read.href = link.href
    player.poster = film.replace('.mp4', '.webp')
    toggle.disabled = scrub.disabled = false
    player.src = film
    if (!reduced.matches) play(player)
  }
  opener.onclick = () => { pauseStudies(); dialog.showModal(); select(index) }
  dialog.querySelector('[data-close]').onclick = () => dialog.close()
  dialog.querySelector('[data-prev]').onclick = () => select(index - 1)
  dialog.querySelector('[data-next]').onclick = () => select(index + 1)
  dialog.addEventListener('keydown', e => {
    if (e.target === scrub || e.altKey || e.metaKey || e.ctrlKey) return
    if (e.key === 'ArrowRight') select(index + 1)
    else if (e.key === 'ArrowLeft') select(index - 1)
  })
  dialog.addEventListener('close', () => {
    cancelAnimationFrame(frame)
    player.pause()
    player.removeAttribute('src')
    player.load()
  })
  reduced.addEventListener('change', () => player.pause())
}
