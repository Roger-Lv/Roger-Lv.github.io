;(() => {
  const $ = (q) => document.querySelector(q)
  const rail = $('.rail'),
    toc = $('.chapters'),
    article = $('.prose')
  const headings = [...toc.querySelectorAll('a')]
    .map((a) => {
      try {
        return [a, document.getElementById(decodeURIComponent(a.hash.slice(1)))]
      } catch {
        return [a, null]
      }
    })
    .filter(([, el]) => el)
  const menu = $('[data-index]')
  menu.hidden = !headings.length
  function setOpen(value) {
    rail.classList.toggle('expanded', value)
    menu.setAttribute('aria-expanded', String(value))
  }
  menu.onclick = () => {
    setOpen(!rail.classList.contains('expanded'))
  }
  document.addEventListener('click', (e) => {
    if (e.target.closest('.chapters a') || !rail.contains(e.target)) setOpen(false)
  })
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && rail.classList.contains('expanded')) {
      setOpen(false)
      menu.focus()
    }
  })
  let last, pending
  const progress = $('.progress')
  // Each bar measures the actual distance from a heading to the next.
  // A native range input provides a single keyboard stop for the whole track.
  let meter, marks, message
  function measure() {
    if (!meter) return
    const bottom = article.getBoundingClientRect().bottom
    const offsets = headings.map(([, el]) => el.getBoundingClientRect().top)
    const sizes = offsets.map((top, i) => Math.sqrt(Math.max(0, (offsets[i + 1] ?? bottom) - top)))
    const scale = Math.max(1, ...sizes)
    marks.forEach((bar, i) => (bar.style.height = 4 + (26 * sizes[i]) / scale + 'px'))
  }
  function highlight(i) {
    const text = headings[i][0].textContent
    meter.value = i
    meter.setAttribute('aria-valuetext', text)
    message.textContent = text
    marks.forEach((bar, j) => bar.classList.toggle('current', j === i))
  }
  if (progress && headings.length > 1) {
    const track = document.createElement('div')
    track.className = 'section-meter'
    meter = document.createElement('input')
    meter.type = 'range'
    meter.min = 0
    meter.max = headings.length - 1
    meter.setAttribute('aria-label', '按章节跳转')
    message = document.createElement('span')
    message.setAttribute('aria-hidden', 'true')
    marks = headings.map(() => document.createElement('i'))
    track.append(...marks, meter, message)
    toc.before(track)
    measure()
    meter.oninput = () => highlight(Number(meter.value))
    meter.onchange = () => headings[Number(meter.value)][0].click()
    meter.onpointermove = (e) => {
      if (!e.buttons)
        message.textContent =
          headings[
            Math.max(
              0,
              Math.min(
                headings.length - 1,
                Math.floor((e.offsetX / meter.clientWidth) * headings.length),
              ),
            )
          ][0].textContent
    }
  }
  function sync() {
    pending = false
    let active = headings[0]?.[0]
    for (const [link, h] of headings) {
      if (h.getBoundingClientRect().top > 125) break
      active = link
    }
    if (progress) {
      const box = article.getBoundingClientRect()
      const value = Math.max(
        0,
        Math.min(1, (innerHeight * 0.48 - box.top) / Math.max(1, box.height - innerHeight * 0.52)),
      )
      progress.style.transform = 'scaleX(' + value + ')'
    }
    if (active && last !== active) {
      last?.removeAttribute('aria-current')
      last = active
      if (meter) highlight(headings.findIndex(([link]) => link === active))
      active.setAttribute('aria-current', 'location')
      const box = toc.getBoundingClientRect(),
        pos = active.getBoundingClientRect()
      if (pos.top < box.top || pos.bottom > box.bottom)
        toc.scrollTop += pos.top - box.top - box.height * 0.4
    }
  }
  sync()
  addEventListener(
    'scroll',
    () => {
      if (!pending) pending = requestAnimationFrame(sync)
    },
    { passive: true },
  )
  new ResizeObserver(() => {
    measure()
    sync()
  }).observe(article)
  if ($('.size')) {
    let size = 18
    try {
      size = Number(localStorage.getItem('reading-size')) || 18
    } catch {}
    function adjust(by) {
      size = Math.min(23, Math.max(16, size + by))
      article.style.setProperty('--reading', size + 'px')
      if (by)
        try {
          localStorage.setItem('reading-size', size)
        } catch {}
    }
    adjust(0)
    $('.size').firstElementChild.onclick = () => adjust(-1)
    $('.size').lastElementChild.onclick = () => adjust(1)
    function focus(on) {
      setOpen(false)
      document.body.classList.toggle('focused', on)
      $('.exit-focus').hidden = !on
      ;(on ? $('.exit-focus') : $('[data-focus]')).focus({ preventScroll: true })
    }
    $('[data-focus]').onclick = () => focus(true)
    $('.exit-focus').onclick = () => focus(false)
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && document.body.classList.contains('focused')) focus(false)
    })
  }
  async function copy(el, text) {
    const old = el.textContent
    try {
      await navigator.clipboard.writeText(text)
      el.textContent = '已复制'
    } catch {
      el.textContent = '请手动复制'
    }
    setTimeout(() => {
      el.textContent = old
    }, 1600)
  }
  const share = $('[data-share]')
  if (share)
    share.onclick = (e) => {
      e.preventDefault()
      copy(share, share.href)
    }
  for (const figure of article.querySelectorAll('figure.highlight')) {
    const tools = document.createElement('div'),
      button = document.createElement('button')
    tools.className = 'code-tools'
    tools.textContent = figure.classList[1] || 'code'
    button.textContent = '复制'
    button.onclick = () =>
      copy(
        button,
        [...figure.querySelectorAll('.code .line')].map((line) => line.textContent).join('\n'),
      )
    tools.append(button)
    figure.before(tools)
  }
  for (const table of article.querySelectorAll('table')) {
    if (table.closest('.highlight')) continue
    const box = document.createElement('div')
    box.className = 'table-scroll'
    table.before(box)
    box.append(table)
  }
  const dialog = document.createElement('dialog')
  dialog.className = 'zoom'
  const photo = new Image()
  const close = document.createElement('button')
  close.textContent = '关闭 ×'
  dialog.append(close, photo)
  document.body.append(dialog)
  dialog.onclick = (e) => {
    if (e.target === photo) photo.classList.toggle('actual')
    else dialog.close()
  }
  for (const img of article.querySelectorAll('img')) {
    if (img.closest('a') && !img.closest('.probe-drawing')) continue
    img.tabIndex = 0
    img.setAttribute('role', 'button')
    if (!img.alt) img.setAttribute('aria-label', '放大图片')
    img.onclick = (e) => {
      e.preventDefault()
      photo.src = img.closest('.probe-drawing')?.href || img.currentSrc || img.src
      photo.alt = img.alt
      photo.className = ''
      dialog.showModal()
    }
    img.onkeydown = (e) => {
      if (['Enter', ' '].includes(e.key)) {
        e.preventDefault()
        img.click()
      }
    }
  }
})()
