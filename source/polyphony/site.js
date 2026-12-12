;(() => {
  const root = document.documentElement
  const $ = (q) => document.querySelector(q)
  const motion = matchMedia('(prefers-reduced-motion: no-preference)')
  // Assign the same name only to the article being opened. Clear it before
  // this document can be restored from the back/forward cache.
  let heading
  addEventListener('pageswap', (e) => {
    if (!e.viewTransition || !heading || !motion.matches) return
    const el = heading
    el.style.viewTransitionName = 'story'
    e.viewTransition.finished.finally(() => el.style.removeProperty('view-transition-name'))
  })
  addEventListener('pageshow', () => {
    heading?.style.removeProperty('view-transition-name')
    heading = null
  })
  const choices = [...document.querySelectorAll('.stills img')]
  function select(i) {
    choices.forEach((img, j) => img.classList.toggle('active', j === i))
  }
  $('[data-menu]').onclick = () => {
    choices.forEach((img) => {
      if (!img.src) img.src = img.dataset.src
    })
    select(0)
    $('#directory').showModal()
  }
  for (const el of document.querySelectorAll('[data-lane]')) {
    el.onfocus = el.onpointerenter = () => select(Number(el.dataset.lane))
  }
  if ($('.catalog')) {
    const lead = $('.lead'),
      map = $('.feature .portal')
    for (const link of document.querySelectorAll('.row')) {
      link.onfocus = link.onpointerenter = () => {
        if (lead.href === link.href) return
        lead.href = link.href
        map.href = '/atlas/?post=' + encodeURIComponent(link.getAttribute('href'))
        $('.feature .eyebrow').textContent = link.querySelector('time').textContent
        $('.lead h2').textContent = link.querySelector('span').textContent
        $('.lead p').textContent = link.dataset.summary
        if (motion.matches)
          lead.parentElement.animate(
            [
              { transform: 'perspective(800px) rotateY(12deg) translateZ(-50px)', opacity: 0.45 },
              { transform: 'none', opacity: 1 },
            ],
            { duration: 370, easing: 'ease-out' },
          )
      }
    }
  }
  addEventListener('click', (e) => {
    if (e.button !== 0 || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey)
      return
    const a = e.target.closest('a[href]')
    heading =
      root.dataset.polyphony === 'post'
        ? null
        : a?.querySelector('.row span, .leaf span, .lead h2, .results strong') ||
          a?.closest('.pick-title, .record-title')
    if (a?.origin === location.origin && /^\/\d{4}\//.test(a.pathname)) {
      try {
        sessionStorage.setItem('selected-post', a.pathname)
      } catch {}
    }
  })
  const production = location.hostname === 'roger-lv.github.io'
  // Keep deep links to the old home profile working.
  if (
    root.dataset.polyphony === 'home' &&
    location.hash &&
    !['#body-wrap', '#content', '#writing', '#arrival', '#profile', '#network'].includes(
      location.hash,
    )
  )
    location.replace('/about/' + location.hash)
  function theme() {
    $('meta[name=theme-color]').content = root.dataset.theme === 'dark' ? '#090908' : '#f4f3ed'
    $('[data-theme-switch]').setAttribute('aria-pressed', String(root.dataset.theme === 'light'))
  }
  theme()
  $('[data-theme-switch]').onclick = () => {
    root.dataset.theme = root.dataset.theme === 'dark' ? 'light' : 'dark'
    try {
      localStorage.setItem('polyphony-theme', root.dataset.theme)
    } catch {}
    theme()
  }

  for (const dialog of document.querySelectorAll('dialog.drawer')) {
    dialog.querySelector('[data-close]').onclick = () => dialog.close()
    dialog.onclick = (e) => {
      if (e.clientX < dialog.getBoundingClientRect().left && e.target === dialog) dialog.close()
    }
  }
  function script(src) {
    return new Promise((resolve, reject) => {
      const el = document.createElement('script')
      el.src = src
      el.onload = resolve
      el.onerror = reject
      document.head.append(el)
    })
  }
  if (production) {
    script('https://events.vercount.one/js').catch(() => {})
    const flag = $('[data-visitor-counter]')
    if (flag) flag.src = flag.dataset.src
  }
  const form = $('#vcomment')
  if (form)
    form.parentElement.addEventListener('toggle', async () => {
      if (!form.parentElement.open || form.dataset.loaded) return
      form.dataset.loaded = 'yes'
      form.textContent = '正在载入留言…'
      try {
        await script('https://cdn.jsdelivr.net/npm/valine@1.5.3/dist/Valine.min.js')
        form.replaceChildren()
        new window.Valine({
          ...JSON.parse(form.dataset.settings),
          el: '#vcomment',
          path: location.pathname,
        })
      } catch {
        form.textContent = '留言服务暂时无法连接。收起后重新展开可重试。'
        delete form.dataset.loaded
      }
    })
  const fold = (s) => s.normalize('NFKC').toLowerCase()
  const directory = $('.directory')
  if (directory) {
    const terms = Array.from(directory.querySelectorAll('[data-terms]'), (el) => [
      el,
      fold(el.dataset.terms),
    ])
    directory.querySelector('input').oninput = (e) => {
      const q = fold(e.target.value.trim())
      let n = 0
      for (const [el, text] of terms) {
        el.hidden = !text.includes(q)
        if (!el.hidden) n++
      }
      directory.querySelector('output').textContent = n + ' / ' + terms.length
    }
  }
  const finder = $('.finder'),
    field = finder.querySelector('input')
  const result = $('.results'),
    status = $('.feedback'),
    more = $('.more')
  const search = $('#search')
  let articles = [],
    full,
    ready,
    timer,
    limit = 12
  // The small shared catalogue is useful immediately. Request the full text only after typing.
  async function catalogue() {
    const data = await fetch('/atlas/posts.json').then((r) => r.json())
    articles = data.posts.map((p) => ({
      ...p,
      head: fold(p.title),
      topics: fold([...p.tags, ...p.categories, p.group].join(' ')),
      body: fold(p.summary),
    }))
  }
  const normalizeURL = (url) => decodeURIComponent(url).normalize('NFC')
  async function index() {
    const xml = await fetch('/search.xml').then((r) => r.text())
    const tree = new DOMParser().parseFromString(xml, 'text/xml')
    if (tree.querySelector('parsererror')) throw Error('Invalid index')
    const all = new Map(articles.map((p) => [normalizeURL(p.url), p]))
    for (const entry of tree.querySelectorAll('entry')) {
      const p = all.get(normalizeURL(entry.querySelector('url').textContent))
      if (p) {
        p.text = entry.querySelector('content').textContent.replace(/\s+/g, ' ')
        p.body = fold(p.text)
      }
    }
  }
  function mark(el, text, words) {
    const hits = words
      .map((word) => [fold(text).indexOf(word), word])
      .filter(([i]) => i >= 0)
      .sort((a, b) => a[0] - b[0])
    if (!hits.length) {
      el.textContent = text
      return
    }
    const [at, word] = hits[0]
    const token = document.createElement('mark')
    token.textContent = text.slice(at, at + word.length)
    el.append(text.slice(0, at), token, text.slice(at + word.length))
  }
  function render(words, hint) {
    let matches = []
    for (const p of articles) {
      let rank = 0
      for (const w of words) {
        const score = p.head.includes(w)
          ? 12
          : p.topics.includes(w)
            ? 8
            : p.body.includes(w)
              ? 1
              : 0
        if (!score) {
          rank = -1
          break
        }
        rank += score
      }
      if (rank >= 0) matches.push({ p, rank })
    }
    matches.sort((a, b) => b.rank - a.rank)
    result.replaceChildren()
    status.textContent = words.length ? matches.length + ' 篇' + hint : '最近发布'
    more.hidden = matches.length <= limit
    for (const { p } of matches.slice(0, limit)) {
      const a = document.createElement('a'),
        title = document.createElement('strong'),
        date = document.createElement('time')
      mark(title, p.title, words)
      date.textContent = p.date + ' · ' + p.group
      a.href = p.url
      a.append(title, date)
      if (words.length) {
        const snippet = document.createElement('p')
        const start = p.text ? Math.max(0, p.body.indexOf(words[0]) - 25) : 0
        const text = p.text && p.body.includes(words[0]) ? p.text : p.summary
        mark(
          snippet,
          (start ? '…' : '') +
            text.slice(start, start + 98) +
            (text.length > start + 98 ? '…' : ''),
          words,
        )
        a.append(snippet)
      }
      result.append(a)
    }
  }
  let generation = 0
  async function show() {
    const stamp = ++generation
    const q = field.value.trim(),
      words = fold(q).split(/\s+/).filter(Boolean)
    if (!search)
      history.replaceState(null, '', q ? '?q=' + encodeURIComponent(q) : location.pathname)
    try {
      await (ready ||= catalogue())
      if (stamp !== generation) return
      render(words, ' · 正在检索全文')
      if (!words.length) return
      await (full ||= index())
      if (stamp === generation) render(words, '')
    } catch {
      if (!articles.length) {
        ready = null
        status.textContent = '索引不可用，请稍后重试或浏览归档。'
      } else {
        full = null
        render(words, ' · 正文索引不可用，已检索标题、标签与摘要')
      }
    }
  }
  field.oninput = () => {
    clearTimeout(timer)
    limit = 12
    timer = setTimeout(show, 120)
  }
  field.onkeydown = (e) => {
    if (e.key === 'Enter' && !e.isComposing) result.querySelector('a')?.click()
  }
  more.onclick = () => {
    limit += 18
    show()
  }
  function open(e) {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
    e.preventDefault()
    search?.showModal()
    field.focus()
    show()
  }
  $('[data-search]').onclick = open
  if (!search) {
    field.value = new URLSearchParams(location.search).get('q') || ''
    show()
  }
  addEventListener('keydown', (e) => {
    if (
      e.isComposing ||
      e.target.closest('input,textarea,select,[contenteditable]') ||
      $('dialog[open]')
    )
      return
    if (e.key === '/') open(e)
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault()
      search?.showModal()
      field.focus()
      show()
    }
  })
})()
