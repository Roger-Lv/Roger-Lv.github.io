// Public-domain Natural Earth land samples and label points, projected orthographically.
(() => {
  'use strict'
  const card = document.getElementById('visitor-map')
  if (!card) return
  const sky = card.querySelector('.visitor-atlas__sky')
  const canvas = sky.querySelector('canvas')
  const context = canvas.getContext('2d')
  const motion = sky.querySelector('button')
  const picker = card.querySelector('select')
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)')
  const rad = Math.PI / 180
  let longitude = 92 * rad
  let latitude = 24 * rad
  let points, regions, selection, drag
  let confirmedPins = []
  let visible = false, paused = reducedMotion.matches, frame = 0, previous = 0

  function vector(lat, lon) {
    const parallel = Math.cos(lat * rad)
    return [parallel * Math.cos(lon * rad), Math.sin(lat * rad), parallel * Math.sin(lon * rad)]
  }

  function draw() {
    if (!points) return
    const width = sky.clientWidth, height = sky.clientHeight
    if (!width || !height) return
    const scale = Math.min(window.devicePixelRatio || 1, 2)
    if (canvas.width !== Math.round(width * scale) || canvas.height !== Math.round(height * scale)) {
      canvas.width = Math.round(width * scale)
      canvas.height = Math.round(height * scale)
    }
    context.setTransform(scale, 0, 0, scale, 0, 0)
    context.clearRect(0, 0, width, height)
    const cx = width * .5, cy = height * .51, radius = Math.min(width * .407, height * .45)
    const sinLon = Math.sin(longitude), cosLon = Math.cos(longitude)
    const sinLat = Math.sin(latitude), cosLat = Math.cos(latitude)
    const globe = context.createRadialGradient(cx - radius * .45, cy - radius * .6, 0, cx, cy, radius)
    globe.addColorStop(0, '#273325')
    globe.addColorStop(.78, '#111a13')
    globe.addColorStop(1, '#0c140e')
    context.fillStyle = globe
    context.beginPath()
    context.arc(cx, cy, radius, 0, Math.PI * 2)
    context.fill()
    context.strokeStyle = '#596849'
    context.lineWidth = .65
    context.stroke()
    context.fillStyle = '#bdd19c'
    function project([x, y, z], isPin) {
      const horizontal = x * cosLon + z * sinLon
      const depth = y * sinLat + horizontal * cosLat
      if (depth <= 0) return
      const px = cx + (z * cosLon - x * sinLon) * radius
      const py = cy - (y * cosLat - horizontal * sinLat) * radius
      if (isPin) {
        context.globalAlpha = .28
        context.beginPath()
        context.arc(px, py, radius * .048, 0, 2 * Math.PI)
        context.fill()
        context.globalAlpha = 1
        context.beginPath()
        context.arc(px, py, Math.max(3, radius * .023), 0, 2 * Math.PI)
        context.fill()
        return
      }
      const size = Math.max(.72, radius / 110)
      context.globalAlpha = .25 + .7 * depth
      context.fillRect(px, py, size * (.55 + .45 * depth), size)
    }
    for (const point of points) project(point, false)
    for (const pin of confirmedPins) project(pin, true)
    if (selection) project(selection, true)
    context.globalAlpha = 1
  }

  function tick(time) {
    frame = 0
    if (previous && time - previous < 42) { frame = requestAnimationFrame(tick); return }
    if (previous) longitude += Math.min(time - previous, 100) * .000047
    previous = time
    draw()
    frame = requestAnimationFrame(tick)
  }

  function sync() {
    if (frame) cancelAnimationFrame(frame)
    frame = previous = 0
    motion.textContent = paused ? 'Rotate globe' : 'Pause rotation'
    if (visible && !document.hidden && points) {
      draw()
      if (!paused) frame = requestAnimationFrame(tick)
    }
  }

  async function loadGlobe() {
    const response = await fetch('/visitor-map/atlas.json?v=2')
    if (!response.ok) throw new Error('Atlas unavailable')
    const atlas = await response.json()
    points = atlas.rows.flatMap(([lat, count, columns]) =>
      columns.map(col => vector(lat, (col + .5) * 360 / count - 180)))
    regions = atlas.regions
    // Only mark countries verified in this profile’s own live counter.
    confirmedPins = atlas.observations.countries.filter(code => regions[code]).map(code => vector(...regions[code]))
    const checked = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(new Date(atlas.observations.date + 'T00:00:00Z'))
    const note = card.querySelector('[data-pin-date]')
    note.textContent = 'Pins verified ' + checked
    note.hidden = false
    const names = typeof Intl.DisplayNames === 'function' ? new Intl.DisplayNames(['en'], { type: 'region' }) : null
    const options = Object.keys(regions).map(code => [code, names?.of(code) || code])
    options.sort((a, b) => a[1].localeCompare(b[1], 'en'))
    for (const [code, name] of options) picker.add(new Option(name + ' · ' + code, code))
    picker.closest('label').hidden = false
    motion.hidden = false
    sync()
  }

  if (!context) { sky.hidden = true; return }
  motion.addEventListener('click', () => { paused = !paused; sync() })
  picker.addEventListener('change', () => {
    const location = regions[picker.value]
    selection = location ? vector(...location) : null
    if (location) {
      latitude = location[0] * rad
      longitude = location[1] * rad
      paused = true
    }
    sync()
  })
  canvas.addEventListener('pointerdown', event => {
    if (event.button !== 0 || !points) return
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY, longitude, latitude }
    canvas.setPointerCapture(event.pointerId)
  })
  canvas.addEventListener('pointermove', event => {
    if (!drag || drag.id !== event.pointerId) return
    const dx = event.clientX - drag.x
    const dy = event.clientY - drag.y
    if (Math.abs(dx) + Math.abs(dy) < 4) return
    paused = true
    longitude = drag.longitude - dx * .009
    latitude = Math.max(-1.45, Math.min(1.45, drag.latitude + dy * .009))
    sync()
  })
  canvas.addEventListener('lostpointercapture', () => { drag = null })
  if (reducedMotion.addEventListener) reducedMotion.addEventListener('change', () => { paused = reducedMotion.matches; sync() })
  document.addEventListener('visibilitychange', sync)
  window.addEventListener('pageshow', sync)
  window.addEventListener('pagehide', () => { cancelAnimationFrame(frame); frame = previous = 0 })
  if ('ResizeObserver' in window) new ResizeObserver(() => { if (visible) draw() }).observe(sky)
  let requested = false
  function show(inView) {
    visible = inView
    if (visible && !requested) {
      requested = true
      loadGlobe().catch(() => { sky.hidden = true })
    }
    sync()
  }
  if ('IntersectionObserver' in window) {
    new IntersectionObserver(entries => show(entries[0].isIntersecting),
      { rootMargin: '100px' }).observe(sky)
  } else show(true)
})()
