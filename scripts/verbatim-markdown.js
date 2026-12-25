'use strict'

const { highlight, escapeHTML } = require('hexo-util')
const katex = require('katex')
const { resolve } = require('node:path')
const verbatimPaths = new Set()
const softWrappedPaths = new Set()

// markdown-it normally rewrites punctuation such as "..." even in table cells.
// Give this render its own options; the site's shared parser keeps its defaults.
function keepPunctuation(state) {
  if (!verbatimPaths.has(state.env.postPath)) return
  const parser = Object.create(state.md)
  parser.options = { ...state.md.options, typographer: false }
  state.md = parser
}

function mathMarkup(formula, displayMode) {
  const math = katex.renderToString(formula, { displayMode, output: 'mathml', strict: false })
  return math.slice(math.indexOf('<math'), math.lastIndexOf('</math>') + 7)
}

// Parse inline TeX before Markdown treats its opening backslash as an escape.
// Code spans and fenced examples are already handled by their own rules.
function inlineTex(state, silent) {
  if (!state.src.startsWith('\\(', state.pos) || !verbatimPaths.has(state.env.postPath)) return false
  const end = state.src.indexOf('\\)', state.pos + 2)
  if (end < 0 || end + 2 > state.posMax) return false
  if (!silent) {
    const token = state.push('html_inline', '', 0)
    token.content = mathMarkup(state.src.slice(state.pos + 2, end), false)
  }
  state.pos = end + 2
  return true
}

hexo.extend.filter.register('markdown-it:renderer', parser => {
  if (!parser.core.ruler.getRules('').includes(keepPunctuation)) {
    const renderSoftBreak = parser.renderer.rules.softbreak
    parser.renderer.rules.softbreak = (tokens, index, options, env, renderer) => {
      if (softWrappedPaths.has(env.postPath)) return '\n'
      return renderSoftBreak(tokens, index, options, env, renderer)
    }
    parser.core.ruler.before('normalize', 'verbatim-punctuation', keepPunctuation)
    parser.inline.ruler.before('escape', 'verbatim-inline-tex', inlineTex)
  }
})

// Imported manuscripts keep their original Markdown, including the cover title.
hexo.extend.filter.register('before_post_render', post => {
  if (!post.source) return
  const file = resolve(hexo.source_dir, post.source)
  // Line-wrapped manuscripts use blank lines for paragraphs and explicit Markdown hard breaks.
  if (post.verbatim_markdown && post.manuscript_soft_wrap) softWrappedPaths.add(file)
  else softWrappedPaths.delete(file)
  if (!post.verbatim_markdown) {
    verbatimPaths.delete(file)
    return
  }
  verbatimPaths.add(file)

  // The 2024 POSIX edition moved section 2.5.1. Preserve the imported Markdown.
  if (post.source === '_posts/2026-12-22-linux-fork-printf-buffer.md') {
    post.content = post.content.replace(
      'https://pubs.opengroup.org/onlinepubs/9799919799/functions/V2_chap02.html#tag_15_05_01',
      'https://pubs.opengroup.org/onlinepubs/9799919799/functions/V2_chap02.html#tag_16_05_01',
    )
  }

  // Resolve the companion article and Docker's renamed anchor only in the rendered copy.
  if (post.source === '_posts/2026-12-23-nvidia-driver-capabilities-from-oci-to-mount.md') {
    post.content = post.content
      .replace('上一篇从“CUDA 能用', '[上一篇](/2026/12/23/2026-12-23-gpu-container-driver-mounts-and-debugging/)从“CUDA 能用')
      .replace('docker/container/exec/#set-environment-variables-for-the-exec-process---env--e)', 'docker/container/exec/#env)')
  }

  // The v1.13.1 template ends on the service account line. Keep the source manuscript intact.
  if (post.source === '_posts/2026-12-23-longhorn-manager-daemonset-or-deployment.md') {
    post.content = post.content.replace(
      'deployment-global-manager.yaml#L101-L106)',
      'deployment-global-manager.yaml#L105)',
    )
  }

  if (post.manuscript_reference_list) {
    post.content = require('../lib/manuscript-references')(post.content)
  }

  if (post.pandoc_tex_fragments) {
    post.content = require('../lib/manuscript-tex-fragments')(post.content.trimStart())
  }

  if (post.pandoc_tables) {
    post.content = require('../lib/manuscript-tables')(post.content)
  }

  // Page titles are plain text, while the manuscript can mark commands as inline code.
  const heading = post.content.match(/^\s*# (.*)\n/)
  if (heading && (heading[1] === post.title || heading[1].replace(/`([^`]+)`/g, '$1') === post.title)) {
    post.content = post.content.slice(heading[0].length)
  }

  // Chapter-based manuscripts use their own H1s below the page title.
  if (post.manuscript_chapters) {
    const chapters = /^(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1[ \t]*$|^(#{1,5}) (?!(?:引言|参考资料|附录[：:].*)$)(?=\S)/gm
    post.content = post.content.replace(chapters, (match, fence, hashes) => fence ? match : hashes + '# ')
  }

  // Match whole fences first so a formula written inside an example stays literal.
  post.content = post.content.replace(
    /^(`{3,}|~{3,})([^\n]*)\n([\s\S]*?)\n\1[ \t]*$|^\\\[\n([\s\S]*?)\n\\\][ \t]*$|^\$\$\n([\s\S]*?)\n\$\$[ \t]*$/gm,
    (block, fence, language, code, formula, dollars) => {
      if (fence) {
        // Stack the two independent FD diagrams. Visible edges still represent only file references.
        if (post.source === '_posts/2026-12-22-linux-inode-fd-fork.md' &&
            language.trim() === 'mermaid' && code.includes('先 fork，再各自 open 同一文件')) {
          const layout = '%%{init: {"flowchart":{"wrappingWidth":270,"subGraphTitleMargin":{"top":4,"bottom":32}}}}%%'
          const chart = code.replace('先 fork，再各自', '先 fork，<br/>再各自')
          return [fence + language, layout, chart, '    I ~~~ P2', '    I ~~~ C2', fence].join('\n')
        }
        // Keep the container and Kata paths side by side without drawing a connection.
        if (post.source === '_posts/2026-12-24-sriov-vfio-iommu-kata-gpu.md' &&
            language.trim() === 'mermaid' && code.includes('Kata 整卡直通路径')) {
          const layout = '%%{init: {"flowchart":{"subGraphTitleMargin":{"top":6,"bottom":16}}}}%%'
          return [fence + language, layout, code, '    B ~~~ D', fence].join('\n')
        }
        // Leave room for incoming edges above the GPU and sandbox labels.
        if (post.source === '_posts/2026-12-24-gpu-time-slicing-cuda-context-and-device-plugin.md' &&
            language.trim() === 'mermaid') {
          let layout
          if (code.includes('subgraph Card[')) {
            layout = { flowchart: { nodeSpacing: 82, subGraphTitleMargin: { top: 6, bottom: 16 } } }
          } else if (code.includes('subgraph SA[')) {
            layout = { flowchart: { nodeSpacing: 110, rankSpacing: 78, subGraphTitleMargin: { top: 10, bottom: 24 } } }
          } else if (code.startsWith('gantt')) {
            layout = { gantt: { useWidth: 720, barHeight: 22, barGap: 6, fontSize: 14, sectionFontSize: 14 } }
          }
          if (layout) return [fence + language, '%%{init: ' + JSON.stringify(layout) + '}%%', code, fence].join('\n')
        }
        if (language.trim() !== 'text') return block
        const diagram = highlight(code, { lang: 'plaintext', stripIndent: false, gutter: false })
        return '<hexoPostRenderCodeBlock>' + diagram + '</hexoPostRenderCodeBlock>'
      }
      if (dollars !== undefined) {
        return '<div class="katex-display">' + mathMarkup(dollars, true) + '</div>'
      }
      return '<div>' + mathMarkup(formula, true) + '</div>'
    }
  )
}, 5)

// Keep a manuscript's own numbered contents links usable with Hexo's sidebar TOC.
hexo.extend.filter.register('after_post_render', post => {
  if (!post.manuscript_numbered_toc) return
  const firstSection = post.content.search(/<h2 id="\d+-/)
  if (firstSection < 0) return
  const contents = post.content.slice(0, firstSection)
  const ids = new Map()
  for (const match of contents.matchAll(/<a href="#((\d+)-[^"]+)"/g)) {
    ids.set(match[2], decodeURIComponent(match[1]))
  }
  post.content = post.content.replace(/<h2 id="(\d+)-[^"]+"/g, (heading, number) => {
    const id = ids.get(number)
    return id ? '<h2 id="' + escapeHTML(id) + '"' : heading
  })
}, 25)
