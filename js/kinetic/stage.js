// One clock per visible instrument. Wall time spent off screen is never simulated.
export function stage (canvas, draw, { fps = 30, playing = true, onChange } = {}) {
  const ctx = canvas.getContext('2d')
  if (!ctx || !window.IntersectionObserver || !window.ResizeObserver) return
  const reduced = matchMedia('(prefers-reduced-motion: reduce)')
  let running = playing && !reduced.matches
  let visible = false
  let time = 0
  let frame = 0
  let last = 0
  let interval = 1000 / fps
  let width, height

  function paint (dt) {
    if (!width || !height) return
    ctx.setTransform(canvas.width / width, 0, 0, canvas.height / height, 0, 0)
    ctx.clearRect(0, 0, width, height)
    ctx.save()
    draw({ ctx, width, height, time, dt, dark: document.documentElement.dataset.theme === 'dark' })
    ctx.restore()
  }

  function tick (now) {
    if (!running || !last || now - last >= interval - 1) {
      const dt = running && last ? Math.min(80, now - last) / 1000 : 0
      last = now
      time += dt
      const start = performance.now()
      paint(dt)
      if (performance.now() - start > 14) interval = Math.min(100, interval * 1.2)
    }
    frame = running ? requestAnimationFrame(tick) : 0
  }
  function sync () {
    cancelAnimationFrame(frame)
    frame = last = 0
    onChange?.(running)
    if (visible && !document.hidden) frame = requestAnimationFrame(tick)
  }
  function redraw () {
    if (!frame && visible && !document.hidden) frame = requestAnimationFrame(tick)
  }
  new ResizeObserver(([entry]) => {
    width = entry.contentRect.width
    height = entry.contentRect.height
    const dpr = Math.min(devicePixelRatio, width < 560 ? 1.5 : 2)
    canvas.width = Math.round(width * dpr)
    canvas.height = Math.round(height * dpr)
    redraw()
  }).observe(canvas)
  new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; sync() }).observe(canvas)
  new MutationObserver(redraw).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
  document.addEventListener('visibilitychange', sync)
  reduced.addEventListener('change', () => {
    running = playing && !reduced.matches
    sync()
  })
  return {
    get playing () { return running },
    set playing (value) { running = value; sync() },
    reset () { time = 0; interval = 1000 / fps; sync() },
    redraw
  }
}

export function inks (dark) {
  return dark
    ? ['#ede3cb', '#88c5c0', '#dfaa79', '#b7acda']
    : ['#292e2a', '#236269', '#945129', '#675580']
}
