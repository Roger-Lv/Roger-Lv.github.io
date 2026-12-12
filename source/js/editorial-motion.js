// Slice copies of the typeset ink. Native text keeps its line breaks, selection and accessible name.
(() => {
  const preference = matchMedia('(prefers-reduced-motion: reduce)')
  const hero = document.querySelector('.home-masthead')
  const title = hero?.querySelector('#site-title')
  const clamp = n => Math.max(0, Math.min(1, n))
  let stopMotion

  function splitMasthead () {
    if (!title || !window.ResizeObserver) return () => {}
    const textNode = title.firstChild
    if (textNode?.nodeType !== Node.TEXT_NODE) return () => {}
    const text = textNode.data
    const glyphs = window.Intl?.Segmenter
      ? Array.from(new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text), s => s.segment)
      : Array.from(text)
    const overlay = document.createElement('span')
    overlay.className = 'type-overlay'
    overlay.setAttribute('aria-hidden', 'true')
    title.append(overlay)
    let groups = [], frame = 0, range = 160, progress = -1, previousTime = 0, disposed = false

    let moving = false, intensity = 0, quietTimer = 0

    function measure () {
      if (disposed) return
      title.style.setProperty('--type-settle', '0')
      const box = title.getBoundingClientRect()
      const lineHeight = parseFloat(getComputedStyle(title).lineHeight)
      range = Math.max(85, box.top + scrollY + Math.min(box.height * 0.42, 78))
      const inkRange = document.createRange()
      const fragment = document.createDocumentFragment()
      let offset = 0
      groups = []
      for (const glyph of glyphs) {
        inkRange.setStart(textNode, offset)
        offset += glyph.length
        if (!glyph.trim()) continue
        inkRange.setEnd(textNode, offset)
        const rect = inkRange.getBoundingClientRect()
        const row = Math.floor((rect.top + rect.height / 2 - box.top) / lineHeight)
        const top = row * lineHeight, bottom = top + lineHeight
        const left = rect.left - box.left, right = rect.right - box.left
        const seam = top + lineHeight * 0.54, slant = Math.min(0.08 * lineHeight, rect.width * 0.16)
        const group = document.createElement('span')
        group.className = 'type-glyph'
        for (const upper of [true, false]) {
          const piece = document.createElement('span')
          piece.className = upper ? 'type-piece upper' : 'type-piece lower'
          piece.dataset.ink = text
          const a = upper ? top - 1 : seam + slant
          const b = upper ? top - 1 : seam - slant
          const c = upper ? seam - slant + 0.4 : bottom + 1
          const d = upper ? seam + slant + 0.4 : bottom + 1
          piece.style.clipPath = `polygon(${left}px ${a}px, ${right}px ${b}px, ${right}px ${c}px, ${left}px ${d}px)`
          group.append(piece)
        }
        groups.push(group)
        fragment.append(group)
      }
      overlay.replaceChildren(fragment)
      progress = -1
      schedule()
    }

    function render (now) {
      frame = 0
      const target = clamp(scrollY / range)
      const dt = Math.min(70, now - previousTime)
      previousTime = now
      progress = progress < 0 ? target : progress + (target - progress) * (1 - Math.exp(-dt / 48))
      if (Math.abs(progress - target) < 0.002) progress = target
      const targetIntensity = moving && target > 0 && target < 0.84 ? 1 : 0
      intensity += (targetIntensity - intensity) * (1 - Math.exp(-dt / (moving ? 48 : 105)))
      if (Math.abs(intensity - targetIntensity) < 0.004) intensity = targetIntensity
      const splitting = progress > 0.005 && progress < 0.84 && intensity > 0
      title.classList.toggle('is-split', splitting)
      title.style.setProperty('--type-settle', clamp((progress - 0.84) / 0.16).toFixed(3))
      if (splitting) {
        groups.forEach((g, index) => {
          const delay = 0.24 * index / Math.max(1, groups.length - 1)
          const local = clamp((progress - delay) / 0.60)
          const split = intensity * Math.sin(Math.PI * local) ** 2
          g.style.setProperty('--cut', split.toFixed(3))
        })
      }
      if (progress !== target || intensity !== targetIntensity) schedule()
    }
    function schedule () {
      if (!frame) frame = requestAnimationFrame(render)
    }
    const sizes = new ResizeObserver(measure)
    sizes.observe(hero, { box: 'border-box' })
    document.fonts?.ready.then(measure)
    function onScroll () {
      if (scrollY >= range && progress === 1 && intensity === 0) return
      clearTimeout(quietTimer)
      moving = true
      quietTimer = setTimeout(() => { moving = false; schedule() }, 215)
      schedule()
    }
    window.addEventListener('scroll', onScroll, { passive: true })
    measure()
    return () => {
      disposed = true
      sizes.disconnect()
      cancelAnimationFrame(frame)
      clearTimeout(quietTimer)
      window.removeEventListener('scroll', onScroll)
      title.classList.remove('is-split')
      title.style.removeProperty('--type-settle')
      overlay.remove()
    }
  }

  function revealHeadings () {
    if (!window.IntersectionObserver || !Element.prototype.animate) return () => {}
    const elements = document.querySelectorAll('.index-heading, #post #article-container > h2, .recent-post-item, .archive-month h2, .type-about #article-container > h2')
    const observer = new IntersectionObserver(entries => {
      for (const { target, isIntersecting } of entries) {
        if (!isIntersecting) continue
        observer.unobserve(target)
        if (document.hidden || target.matches(':target, :focus-within')) continue
        if (target.matches('.recent-post-item')) {
          target.classList.add('ink-rule')
          continue
        }
        target.animate([{ color: 'var(--site-accent)' }, { color: 'var(--site-ink)' }], { duration: 420 })
      }
    }, { rootMargin: '0px 0px -6% 0px' })
    for (const el of elements) {
      if (el.getBoundingClientRect().top >= innerHeight * .92) observer.observe(el)
    }
    return () => observer.disconnect()
  }

  function readingScale () {
    const article = document.querySelector('#post #article-container')
    const toc = document.querySelector('.reading-spread .toc-content')
    if (toc) {
      const marker = document.createElement('span')
      marker.className = 'chapter-cursor'
      marker.setAttribute('aria-hidden', 'true')
      toc.append(marker)
      function follow () {
        const current = toc.querySelector('a[aria-current="location"]')
        marker.hidden = !current
        if (!current) return
        marker.style.height = current.offsetHeight + 'px'
        marker.style.transform = 'translateY(' + current.offsetTop + 'px)'
      }
      new MutationObserver(follow).observe(toc, { subtree: true, attributes: true, attributeFilter: ['aria-current'] })
      if (window.ResizeObserver) new ResizeObserver(follow).observe(toc)
      follow()
    }
    if (!article) return
    const ruler = document.createElement('div')
    ruler.className = 'reading-ruler'
    ruler.setAttribute('aria-hidden', 'true')
    document.body.append(ruler)
    // The end of the article, before comments and related posts, marks 100%.
    const percent = document.querySelector('#card-toc .toc-percentage')
    const label = document.createElement('span')
    if (percent) {
      percent.hidden = true
      label.className = 'reading-value'
      percent.after(label)
    }
    let frame = 0
    function update () {
      frame = 0
      const bounds = article.getBoundingClientRect()
      const read = clamp((66 - bounds.top) / Math.max(1, bounds.height - innerHeight + 66))
      ruler.style.setProperty('--read', (100 * read).toFixed(2) + '%')
      const next = Math.round(read * 100) + '%'
      if (label.textContent !== next) label.textContent = next
    }
    function schedule () {
      if (!frame) frame = requestAnimationFrame(update)
    }
    addEventListener('scroll', schedule, { passive: true })
    addEventListener('resize', schedule)
    if (window.ResizeObserver) new ResizeObserver(schedule).observe(article)
    update()
  }

  // Share only the activated title. Browser history restores live DOM styles.
  function pairTitle (event, url) {
    if (!url || !event.viewTransition || preference.matches) return
    const path = new URL(url).pathname
    const anchor = Array.from(document.querySelectorAll('a.article-title, a.article-sort-item-title, .archive-month a, .topic-register a'))
      .find(link => link.pathname === path)
    if (!anchor) return
    anchor.style.viewTransitionName = 'edition-title'
    event.viewTransition.finished.finally(() => { anchor.style.viewTransitionName = '' })
  }
  addEventListener('pageswap', event => pairTitle(event, event.activation?.entry?.url))
  addEventListener('pagereveal', event => pairTitle(event, window.navigation?.activation?.from?.url))
  readingScale()

  function configure () {
    stopMotion?.()
    stopMotion = undefined
    if (preference.matches) return
    const stopHero = splitMasthead()
    const stopHeadings = revealHeadings()
    stopMotion = () => { stopHero(); stopHeadings() }
  }
  configure()
  preference.addEventListener('change', configure)
})()
