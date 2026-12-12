const rooms = [
  ['Afterglow', '余晖', '沿时间改变山脊和太阳的相位', '按月份检索'],
  ['Folds', '叠页', '水平拖动，把一个方向的文章抽出来', '专题书架'],
  ['Overprint', '叠印', '移动指针改变字形压力，点击换版', '领域排印'],
  ['Polyphony', '复调', '拖动改变光束的相位，左右键切换声部', '共享空间'],
  ['Exposure', '显影', '移动指针显影，点击切换研究方向', '作者与文字'],
  ['Hyphae', '菌丝', '沿分枝移向文章，单击换一株', '分类生长'],
]
const n = Number(location.search.slice(1)),
  main = document.querySelector('main')
const make = (el, html) => {
  document.querySelector(el).innerHTML = html
}
if (!rooms[n - 1]) {
  document.querySelector('nav button').remove()
  main.className = 'gallery'
  main.innerHTML =
    '<h1>Six ways in.</h1>' +
    rooms
      .map(
        ([name, label, desc], i) =>
          '<a href="?' +
          (i + 1) +
          '"><span>0' +
          (i + 1) +
          '</span><b>' +
          name +
          ' · ' +
          label +
          '</b><small>' +
          desc +
          '</small><span>↗</span></a>',
      )
      .join('')
} else {
  document.body.className = 'r' + n
  const [name, label, desc] = rooms[n - 1]
  make('nav span', '/ 0' + n + ' &nbsp; ' + name)
  const info = [
    'AI infrastructure &amp; agent systems',
    'AI infrastructure<br> &amp; agent systems',
    'Zhongrenjie Lyu / 研究索引',
    'AI Infrastructure &nbsp; / &nbsp; Agents &nbsp; / &nbsp; Systems',
    'Zhongrenjie Lyu<br> I work on AI infrastructure and agent systems.',
    'AI infrastructure<br> &amp; agent systems',
  ][n - 1]
  main.innerHTML =
    '<canvas></canvas><div class="intro"><h1>' +
    ['Roger Lyu', 'ROGER<br> LYU', 'Roger Lyu', 'Roger Lyu', 'Roger<br> Lyu', 'Roger<br> Lyu'][n - 1] +
    '</h1><p>' +
    info +
    '</p></div><div class="controls"><section><output></output><a></a></section><aside><button aria-label="上一项">←</button><button aria-label="下一项">→</button></aside></div>'
  const canvas = main.querySelector('canvas'),
    ctx = canvas.getContext('2d'),
    { groups, posts } = await fetch('/atlas/posts.json').then((r) => r.json())
  const state = {
    ctx,
    posts,
    groups,
    w: 0,
    h: 0,
    time: 0,
    x: 0.65,
    y: 0.44,
    dx: 0,
    dy: 0,
    index: 0,
    phase: 0,
    dirty: true,
  }
  const months = [...new Set(posts.map((p) => p.date.slice(0, 7)))]
  const mod = await import('./' + name.toLowerCase() + '.js')
  if (mod.ready) await mod.ready(state)
  const link = document.querySelector('section a')
  function record(post) {
    link.href = post.url
    link.textContent = post.title + ' ↗'
    make('output', (n === 1 ? post.date.slice(0, 7) : post.group) + ' &nbsp; / &nbsp; ' + desc)
  }
  function go(delta = 0) {
    const total = n === 1 ? months.length : 6
    state.index = (state.index + delta + total) % total
    state.list = posts.filter((p) =>
      n === 1 ? p.date.startsWith(months[state.index]) : p.group === groups[state.index],
    )
    record(state.list[0])
    state.dirty = true
  }
  state.record = record
  const reduce = matchMedia('(prefers-reduced-motion:reduce)')
  let run = !reduce.matches,
    t0 = 0,
    raf
  const pause = document.querySelector('nav button')
  function paint(t) {
    const dt = t0 ? Math.min(t - t0, 66) : 0
    t0 = t
    if (run) state.time += dt * 0.001
    state.phase += (state.index - state.phase) * (run ? 0.12 : 1)
    ctx.save()
    ctx.clearRect(0, 0, state.w, state.h)
    mod.draw(state)
    ctx.restore()
    state.dirty = false
    raf = run ? requestAnimationFrame(paint) : 0
  }
  const wake = () => {
    if (!raf) raf = requestAnimationFrame(paint)
    pause.textContent = run ? 'Ⅱ' : '▶'
  }
  pause.onclick = () => {
    run = !run
    wake()
  }
  const step = (d) => {
    go(d)
    wake()
  }
  document.querySelectorAll('aside button').forEach((b, i) => (b.onclick = () => step(i ? 1 : -1)))
  addEventListener('keydown', (e) => {
    if (['ArrowLeft', 'ArrowRight'].includes(e.key)) step(e.key === 'ArrowLeft' ? -1 : 1)
  })
  let drag
  canvas.onpointerdown = (e) => {
    drag = e.clientX
    canvas.setPointerCapture(e.pointerId)
  }
  canvas.onpointermove = (e) => {
    state.x = e.offsetX / state.w
    state.y = e.offsetY / state.h
    if (drag != null) {
      state.dx += e.movementX / state.w
      state.dy += e.movementY / state.h
    }
    wake()
  }
  canvas.onpointerup = (e) => {
    if (drag != null) step(e.clientX - drag > 35 ? -1 : 1)
    drag = null
  }
  canvas.onpointercancel = () => {
    drag = null
  }
  new ResizeObserver(() => {
    state.w = canvas.clientWidth
    state.h = canvas.clientHeight
    const dpr = Math.min(1.5, devicePixelRatio)
    canvas.width = state.w * dpr
    canvas.height = state.h * dpr
    ctx.scale(dpr, dpr)
    state.dirty = true
    wake()
  }).observe(canvas)
  go()
}
