// Public-domain Natural Earth land samples and label points, projected orthographically.
(() => {
  'use strict'
  const card = document.getElementById('visitor-map')
  if (!card) return
  const sky = card.querySelector('.visitor-atlas__sky')
  const canvas = sky.querySelector('canvas')
  const context = canvas.getContext('2d')
  const figure = card.querySelector('.visitor-atlas__figure')
  const motion = card.querySelector('.visitor-atlas__motion')
  const picker = card.querySelector('select')
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)')
  const rad = Math.PI / 180
  let longitude = 92 * rad
  let latitude = 24 * rad
  let points, regions, selection, drag
  let confirmedPins = []
  const graticule = []
  // Meridians and parallels use the same projection as the land points.
  for (let lon = -180; lon < 180; lon += 30) {
    graticule.push(Array.from({ length: 61 }, (_, i) => vector(i * 3 - 90, lon)))
  }
  for (let lat = -60; lat <= 60; lat += 30) {
    graticule.push(Array.from({ length: 121 }, (_, i) => vector(lat, i * 3 - 180)))
  }
  let palette
  function readPalette() {
    const style = getComputedStyle(card)
    palette = Object.fromEntries(['ocean', 'limb', 'land', 'grid', 'marker'].map(key => [key, style.getPropertyValue('--atlas-' + key).trim()]))
  }
  let visible = false, paused = reducedMotion.matches, frame = 0, previous = 0

  function vector(lat, lon) {
    const parallel = Math.cos(lat * rad)
    return [parallel * Math.cos(lon * rad), Math.sin(lat * rad), parallel * Math.sin(lon * rad)]
  }

  // A low-order solar declination and equation of time are enough at this scale.
  function daylight(cx, cy, radius, sinLon, cosLon, sinLat, cosLat) {
    const now = new Date()
    const day = (now - Date.UTC(now.getUTCFullYear(), 0, 1)) / 86400000
    const angle = 2 * Math.PI * (day - 80) / 365.2422
    const correction = 9.87 * Math.sin(2 * angle) - 7.53 * Math.cos(angle) - 1.5 * Math.sin(angle)
    const [x, y, z] = vector(23.44 * Math.sin(angle), 180 - 360 * (day % 1) - correction / 4)
    const horizontal = x * cosLon + z * sinLon
    const depth = y * sinLat + horizontal * cosLat
    const dx = z * cosLon - x * sinLon
    const dy = horizontal * sinLat - y * cosLat
    context.save()
    context.translate(cx, cy)
    context.rotate(Math.atan2(dy, dx))
    context.beginPath()
    context.arc(0, 0, radius, Math.PI / 2, 1.5 * Math.PI)
    for (let i = 0; i <= 90; i++) {
      const theta = i * Math.PI / 90
      context.lineTo(-radius * depth * Math.sin(theta), -radius * Math.cos(theta))
    }
    context.closePath()
    context.fillStyle = '#101d30'
    context.globalAlpha = .21
    context.fill()
    context.restore()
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
    const cx = width / 2, cy = height / 2, radius = Math.min(width * .435, height * .445)
    const sinLon = Math.sin(longitude), cosLon = Math.cos(longitude)
    const sinLat = Math.sin(latitude), cosLat = Math.cos(latitude)
    const globe = context.createRadialGradient(cx - radius * .34, cy - radius * .4, 0, cx, cy, radius)
    globe.addColorStop(0, palette.ocean)
    globe.addColorStop(.72, palette.ocean)
    globe.addColorStop(1, palette.limb)
    context.fillStyle = globe
    context.beginPath()
    context.arc(cx, cy, radius, 0, Math.PI * 2)
    context.fill()
    context.strokeStyle = palette.grid
    context.lineWidth = .7
    context.stroke()

    function project([x, y, z]) {
      const horizontal = x * cosLon + z * sinLon
      const depth = y * sinLat + horizontal * cosLat
      if (depth <= 0) return null
      return [cx + (z * cosLon - x * sinLon) * radius, cy - (y * cosLat - horizontal * sinLat) * radius, depth]
    }

    context.globalAlpha = .5
    context.lineWidth = .5
    context.beginPath()
    for (const line of graticule) {
      let connected = false
      for (const vertex of line) {
        const projected = project(vertex)
        if (projected) {
          const [px, py] = projected
          if (connected) context.lineTo(px, py)
          else context.moveTo(px, py)
        }
        connected = Boolean(projected)
      }
    }
    context.stroke()

    context.fillStyle = palette.land
    const size = Math.max(1, radius / 78)
    for (const point of points) {
      const projected = project(point)
      if (!projected) continue
      const [px, py, depth] = projected
      context.globalAlpha = .44 + .54 * depth
      context.fillRect(px, py, size * (.55 + .45 * depth), size)
    }

    context.globalAlpha = 1
    daylight(cx, cy, radius, sinLon, cosLon, sinLat, cosLat)
    // A filled pin denotes a verified visit. A hollow ring locates a selection.
    function drawPin({ code, position }, verified) {
      const projected = project(position)
      if (!projected) return
      const [x, y] = projected
      const r = Math.max(3, radius * .025)
      context.fillStyle = verified ? palette.marker : palette.ocean
      context.strokeStyle = verified ? palette.ocean : palette.land
      context.lineWidth = 1.5
      context.beginPath()
      context.arc(x, y, r + .75, 0, Math.PI * 2)
      context.fill()
      context.stroke()
      if (selection ? code !== selection.code : confirmedPins.length > 1) return
      const right = x <= cx + radius * .68
      const offset = right ? 1 : -1
      context.strokeStyle = verified ? palette.marker : palette.land
      context.lineWidth = .85
      context.beginPath()
      context.moveTo(x + offset * (r + 2), y - 2)
      context.lineTo(x + offset * 12, y - 10)
      context.lineTo(x + offset * 19, y - 10)
      context.stroke()
      context.font = '600 11px ui-monospace, monospace'
      context.textAlign = right ? 'left' : 'right'
      context.textBaseline = 'middle'
      context.strokeStyle = palette.ocean
      context.lineWidth = 3
      context.strokeText(code, x + offset * 22, y - 10)
      context.fillStyle = palette.land
      context.fillText(code, x + offset * 22, y - 10)
    }
    for (const pin of confirmedPins) drawPin(pin, true)
    if (selection && !confirmedPins.some(pin => pin.code === selection.code)) drawPin(selection, false)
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
    motion.dataset.paused = String(paused)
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
    confirmedPins = atlas.observations.countries.filter(code => regions[code]).map(code => ({
      code, position: vector(...regions[code])
    }))
    const names = typeof Intl.DisplayNames === 'function' ? new Intl.DisplayNames(['en'], { type: 'region' }) : null
    const options = Object.keys(regions).map(code => [code, names?.of(code) || code])
    options.sort((a, b) => a[1].localeCompare(b[1], 'en'))
    for (const [code, name] of options) picker.add(new Option(name + ' · ' + code, code))
    for(const button of card.querySelectorAll('[data-country]'))button.onclick=()=>{
      picker.value=button.dataset.country
      picker.dispatchEvent(new Event('change'))
      picker.focus({preventScroll:true})
    }
    readPalette()
    figure.hidden = false
    sync()
  }

  if (!context) return
  new MutationObserver(() => {
    readPalette()
    if (visible) draw()
  }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
  motion.addEventListener('click', () => { paused = !paused; sync() })
  picker.addEventListener('change', () => {
    const location = regions[picker.value]
    selection = location ? { code: picker.value, position: vector(...location) } : null
    if (location) {
      latitude = location[0] * rad
      longitude = location[1] * rad
      paused = true
    }
    const note = card.querySelector('.visitor-atlas__location')
    note.textContent = selection
      ? picker.selectedOptions[0].textContent + (confirmedPins.some(pin => pin.code === selection.code) ? ' · verified visit' : ' · reference only')
      : ''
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
      loadGlobe().catch(() => { figure.hidden = true })
    }
    sync()
  }
  if ('IntersectionObserver' in window) {
    new IntersectionObserver(entries => show(entries[0].isIntersecting),
      { rootMargin: '100px' }).observe(card)
  } else show(true)
})()
