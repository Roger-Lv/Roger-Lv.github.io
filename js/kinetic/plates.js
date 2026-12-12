// The poster is frame zero of the same Cycles sequence. No second drawing layer.
const reduced = matchMedia('(prefers-reduced-motion: reduce)')
const captions = {
  gpu: '四枚芯片沿接点升起，铜色标出已分配的计算单元。沿着芯片间的短总线，可以看到数据依次传递。',
  cloud: '上层给出期望副本数。第三个槽位补齐后，中间的副本失效。上层仍要求三个副本，控制器把它补回。',
  agents: '末端的细线将结果送回中心。下一轮从中心重新分派任务，先分出四个方向，各自再展开三条支线。',
  tokens: '左侧六组向量汇入金色输出。线束粗细与注意力权重同步变化，输出的五个分量按同一组权重加权求和。'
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
    <button type="button" aria-label="关闭" data-close>×</button></header>
    <video playsinline muted preload="metadata" aria-describedby="plate-caption"></video>
    <div class="plate-transport">
      <button data-toggle>播放</button>
      <input type="range" aria-label="图版播放位置" min="0" max="4" step="0.04" value="0">
      <small aria-hidden="true">0.0 / 4 s</small>
    </div>
    <p id="plate-caption"></p><footer><button data-prev aria-label="上一幅">←</button>
    <a></a><button data-next aria-label="下一幅">→</button></footer>`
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
    scrub.setAttribute('aria-valuetext', time.toFixed(1) + ' 秒')
    if (!player.paused && !player.ended && dialog.open) frame = requestAnimationFrame(update)
  }
  function transport () {
    cancelAnimationFrame(frame)
    toggle.textContent = player.ended ? '重播' : player.paused ? '播放' : '暂停'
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
    toggle.textContent = '暂不可用'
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
