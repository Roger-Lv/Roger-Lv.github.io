(() => {
  'use strict'

  const article = document.getElementById('article-container')
  if (!article) return
  for (const code of article.querySelectorAll('pre > code.mermaid, pre > code.language-mermaid')) {
    const wrapper = document.createElement('div')
    const source = document.createElement('pre')
    wrapper.className = 'mermaid-wrap'
    source.className = 'mermaid-src'
    source.textContent = code.textContent
    source.hidden = true
    wrapper.append(source)
    code.parentNode.replaceWith(wrapper)
  }
  const sources = [...article.querySelectorAll('.mermaid-wrap > pre.mermaid-src')]
  if (!sources.length) return
  const engine = window.mermaid
  if (!engine) {
    for (const source of sources) source.hidden = false
    return
  }

  const font = 'system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif'
  const palettes = {
    light: { paper: '#fcfbf7', node: '#e8f1ec', ink: '#213e39', rule: '#77958c', line: '#58746e',
      group: '#f3f2eb', groupRule: '#bcbfb1', note: '#f5ead1', noteInk: '#504630', noteRule: '#baa57a' },
    dark: { paper: '#252824', node: '#2d423c', ink: '#e2eee6', rule: '#839d90', line: '#a5bab0',
      group: '#2a2e29', groupRule: '#58665c', note: '#493f2c', noteInk: '#f1e5cd', noteRule: '#a59167' }
  }

  function configure (mode) {
    const p = palettes[mode]
    engine.initialize({
      startOnLoad: false, securityLevel: 'strict', theme: 'base', fontFamily: font,
      themeVariables: {
        darkMode: mode === 'dark', fontFamily: font, fontSize: '15px', background: p.paper,
        primaryColor: p.node, primaryTextColor: p.ink, primaryBorderColor: p.rule,
        secondaryColor: p.note, secondaryTextColor: p.noteInk, secondaryBorderColor: p.noteRule,
        tertiaryColor: p.group, tertiaryTextColor: p.ink, tertiaryBorderColor: p.groupRule,
        lineColor: p.line, textColor: p.ink, nodeTextColor: p.ink, titleColor: p.ink,
        edgeLabelBackground: p.paper, clusterBkg: p.group, clusterBorder: p.groupRule,
        actorBkg: p.node, actorBorder: p.rule, actorTextColor: p.ink, actorLineColor: p.rule,
        signalColor: p.line, signalTextColor: p.ink, noteBkgColor: p.note,
        noteBorderColor: p.noteRule, noteTextColor: p.noteInk, labelBoxBkgColor: p.group,
        labelBoxBorderColor: p.groupRule, labelTextColor: p.ink, loopTextColor: p.ink,
        activationBkgColor: p.node, activationBorderColor: p.rule
      },
      themeCSS: '.edgeLabel { font-size: 13px; } .nodeLabel { font-weight: 500; }',
      flowchart: { curve: 'basis', nodeSpacing: 36, rankSpacing: 46, padding: 12,
        diagramPadding: 10, useMaxWidth: false },
      sequence: { useMaxWidth: false, mirrorActors: false, actorFontFamily: font,
        messageFontFamily: font, noteFontFamily: font, actorFontSize: 15, messageFontSize: 14,
        noteFontSize: 14, actorMargin: 48, height: 46, width: 128, messageMargin: 32 }
    })
  }

  const resize = new ResizeObserver(entries => {
    for (const { target } of entries) updateSize(target)
  })

  function updateSize (viewport) {
    const svg = viewport.querySelector('svg')
    if (!svg) return
    const wide = svg.viewBox.baseVal.width > viewport.clientWidth * 1.15
    viewport.classList.toggle('wide', wide)
    const button = viewport.nextElementSibling
    button.hidden = !wide
    button.textContent = viewport.classList.contains('fit') ? '放大阅读' : '适应宽度'
    viewport.tabIndex = wide && !viewport.classList.contains('fit') ? 0 : -1
  }

  function installDiagram (source, svg, bindFunctions) {
    const wrap = source.parentElement
    let viewport = wrap.querySelector('.diagram-scroll')
    const firstRender = !viewport
    if (firstRender) {
      viewport = document.createElement('div')
      viewport.className = 'diagram-scroll'
      viewport.id = svg.id + '-viewport'
      viewport.setAttribute('role', 'region')
      viewport.setAttribute('aria-label', '图表')
      const button = document.createElement('button')
      button.type = 'button'
      button.className = 'diagram-size'
      button.hidden = true
      button.setAttribute('aria-controls', viewport.id)
      button.addEventListener('click', () => {
        viewport.classList.toggle('fit')
        updateSize(viewport)
      })
      wrap.append(viewport, button)
      resize.observe(viewport)
    }
    svg.style.removeProperty('max-width')
    viewport.replaceChildren(svg)
    // Some Mermaid flowcharts and state diagrams keep the temporary measurement canvas in their viewBox.
    // Only trim an oversized frame, after mounting the final nodes and edge labels.
    const box = svg.viewBox.baseVal
    if (svg.matches('.flowchart, [aria-roledescription="stateDiagram"]')) {
      const bounds = svg.getBBox()
      if (bounds.width > 0 && bounds.height > 0 &&
          (box.width > 1.5 * bounds.width || box.height > 1.5 * bounds.height)) {
        const w = bounds.width + 20, h = bounds.height + 20
        svg.setAttribute('viewBox', [bounds.x - 10, bounds.y - 10, w, h].join(' '))
        svg.setAttribute('width', w)
        svg.setAttribute('height', h)
        if (firstRender) viewport.classList.add('fit')
      }
    }
    if (box.width) viewport.style.setProperty('--diagram-width', box.width + 'px')
    if (bindFunctions) bindFunctions(viewport)
    source.hidden = true
    updateSize(viewport)
  }

  let requested = 0, running = false, nextId = 0
  async function render () {
    requested++
    if (running) return
    running = true
    try {
      let revision
      do {
        revision = requested
        const mode = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light'
        configure(mode)
        for (const source of sources) {
          const staging = document.createElement('div')
          staging.className = 'diagram-measure'
          document.body.append(staging)
          try {
            const result = await engine.render('article-diagram-' + (++nextId), source.textContent, staging)
            if (revision !== requested) break
            staging.innerHTML = result.svg
            installDiagram(source, staging.querySelector('svg'), result.bindFunctions)
          } catch (error) {
            if (!source.parentElement.querySelector('.diagram-scroll')) source.hidden = false
            console.warn('Mermaid diagram:', error)
          } finally {
            staging.remove()
          }
        }
      } while (revision !== requested)
    } finally {
      running = false
    }
  }
  new MutationObserver(render).observe(document.documentElement, {
    attributes: true, attributeFilter: ['data-theme']
  })
  render()
})()
