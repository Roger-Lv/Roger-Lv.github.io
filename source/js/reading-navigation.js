// Keep the chapter index in the same navigation strip as search on small screens.
(() => {
  const post = document.querySelector('#body-wrap.post')
  const tools = document.getElementById('rightside')
  const menus = post?.querySelector('#menus')
  if (!tools || !menus) return

  const smallScreen = matchMedia('(max-width: 900px)')
  const button = tools.querySelector('#mobile-toc-button')
  const card = post.querySelector('#card-toc')
  const readMode = tools.querySelector('#readmode')
  const footerLinks = post.querySelector('.colophon-links')

  if (readMode && footerLinks) {
    const reader = document.createElement('button')
    reader.type = 'button'
    reader.className = 'reader-mode-link'
    reader.textContent = readMode.title
    footerLinks.insertBefore(reader, footerLinks.querySelector('#footer-theme'))
    reader.addEventListener('click', () => {
      readMode.click()
      const exit = document.querySelector('.exit-readmode')
      if (!exit) return
      exit.setAttribute('aria-label', 'Exit reading mode')
      exit.focus({preventScroll: true})
      exit.addEventListener('click', () => reader.focus({preventScroll: true}), {once: true})
    })
  }

  if (card && button) {
    button.textContent = button.title || 'Contents'
    menus.prepend(button)

    function setOpen (open) {
      card.classList.toggle('open', open)
      button.setAttribute('aria-expanded', String(open))
    }
    button.addEventListener('click', () => {
      const open = !card.classList.contains('open')
      setOpen(open)
      if (open) requestAnimationFrame(() => {
        if (!card.classList.contains('open')) return
        const link = card.querySelector('.toc-link.active') || card.querySelector('.toc-link')
        link?.focus({preventScroll: true})
        if (link) card.scrollTop += link.getBoundingClientRect().top - card.getBoundingClientRect().top - card.clientHeight / 2
      })
    })
    document.addEventListener('click', event => {
      if (card.classList.contains('open') && !card.contains(event.target) && !button.contains(event.target)) setOpen(false)
    })
    document.addEventListener('focusin', event => {
      if (card.classList.contains('open') && !card.contains(event.target) && event.target !== button) setOpen(false)
    })
    document.addEventListener('keydown', event => {
      if (!card.classList.contains('open')) return
      if (event.key === 'Escape') {
        setOpen(false)
        button.focus({preventScroll: true})
      } else if (event.key === 'Tab' && card.contains(event.target)) {
        // The panel lives after the article in DOM order. Return to the header
        // at its edges so keyboard readers do not jump to the foot of the page.
        const links = Array.from(card.querySelectorAll('.toc-link')).filter(link => link.getClientRects().length)
        if (event.target !== (event.shiftKey ? links[0] : links.at(-1))) return
        event.preventDefault()
        setOpen(false)
        const next = menus.querySelector('button.search') || menus.querySelector('#toggle-menu')
        const control = event.shiftKey ? button : next || button
        control.focus({preventScroll: true})
      }
    })
    card.addEventListener('click', event => {
      const link = event.target.closest('.toc-link[href^="#"]')
      if (!smallScreen.matches || !link) return
      setOpen(false)
      // Fragment navigation scrolls to the section. Keep keyboard reading there.
      const heading = document.getElementById(decodeURIComponent(link.hash.slice(1)))
      if (heading) {
        if (!heading.hasAttribute('tabindex')) heading.tabIndex = -1
        heading.focus({preventScroll: true})
      }
    })
    smallScreen.addEventListener('change', () => setOpen(false))
  }
  document.body.classList.add('reading-edition')
})()
