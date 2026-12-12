// The article already contains the full event log, including the no-script edition.
function mount (figure) {
  const { lanes, cases } = JSON.parse(figure.dataset.model)
  const select = figure.querySelector('select')
  const [play, step, reset] = figure.querySelectorAll('button')
  const score = figure.querySelector('.event-score')
  const note = figure.querySelector('.event-note')
  const progress = figure.querySelector('output')
  let events, timer, index
  function element (kind, className, text) {
    const node = document.createElement(kind)
    node.className = className
    node.textContent = text
    return node
  }
  function stop () {
    clearInterval(timer)
    timer = undefined
    play.textContent = index === events.length - 1 ? 'Replay' : 'Play'
  }
  function show () {
    const [, updates, explanation] = events[index]
    const state = Object.assign({}, ...events.slice(0, index + 1).map(e => e[1]))
    for (const [row, line] of [...score.children].entries()) {
      const lane = lanes[row - 1]
      if (lane) {
        line.lastChild.textContent = state[lane] || '—'
        line.classList.toggle('changed', Object.hasOwn(updates, lane))
      }
      for (const [n, mark] of [...line.querySelectorAll('.event-mark')].entries()) {
        mark.classList.toggle('current', n === index)
        mark.classList.toggle('past', n < index)
      }
    }
    note.textContent = explanation
    progress.textContent = index + 1 + ' / ' + events.length
    step.disabled = index === events.length - 1
    if (step.disabled) stop()
  }
  function initialise () {
    events = cases[select.selectedIndex]
    index = 0
    stop()
    score.replaceChildren()
    score.style.setProperty('--events', events.length)
    for (const lane of ['', ...lanes]) {
      const line = element('div', 'event-row', '')
      line.append(element('span', 'actor', lane))
      for (const [phase, updates] of events) {
        const mark = element('span', 'event-mark', lane ? '' : phase)
        if (Object.hasOwn(updates, lane)) {
          mark.classList.add('signal')
          mark.title = updates[lane]
        }
        line.append(mark)
      }
      line.append(element('span', 'lane-state', lane ? '' : 'State'))
      score.append(line)
    }
    show()
  }
  function advance () {
    if (index < events.length - 1) index++
    show()
  }
  play.addEventListener('click', () => {
    if (timer) return stop()
    if (index === events.length - 1) initialise()
    play.textContent = 'Pause'
    timer = setInterval(advance, 3400)
  })
  step.addEventListener('click', () => { stop(); advance() })
  reset.addEventListener('click', initialise)
  select.addEventListener('change', initialise)
  initialise()
  figure.querySelector('.study-interactive').hidden = false
  figure.querySelector('.study-fallback').hidden = true
  if (window.IntersectionObserver) new IntersectionObserver(([entry]) => {
    if (!entry.isIntersecting) stop()
  }).observe(figure)
  document.addEventListener('visibilitychange', () => { if (document.hidden) stop() })
}
document.querySelectorAll('.system-study').forEach(mount)
