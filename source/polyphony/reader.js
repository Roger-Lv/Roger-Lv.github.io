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
  new ResizeObserver(sync).observe(article)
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
      copy(button, [...figure.querySelectorAll('.code .line')].map((line) => line.textContent).join('\n'))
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
