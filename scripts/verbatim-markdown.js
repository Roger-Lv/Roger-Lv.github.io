'use strict'

const { highlight } = require('hexo-util')
const katex = require('katex')
const { resolve } = require('node:path')
const verbatimPaths = new Set()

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
    parser.core.ruler.before('normalize', 'verbatim-punctuation', keepPunctuation)
    parser.inline.ruler.before('escape', 'verbatim-inline-tex', inlineTex)
  }
})

// Imported manuscripts keep their original Markdown, including the cover title.
hexo.extend.filter.register('before_post_render', post => {
  if (!post.source) return
  const file = resolve(hexo.source_dir, post.source)
  if (!post.verbatim_markdown) {
    verbatimPaths.delete(file)
    return
  }
  verbatimPaths.add(file)

  if (post.pandoc_tables) {
    post.content = require('../lib/manuscript-tables')(post.content)
  }

  const heading = '# ' + post.title + '\n'
  if (post.content.startsWith(heading)) post.content = post.content.slice(heading.length)

  // Match whole fences first so a formula written inside an example stays literal.
  post.content = post.content.replace(
    /^(`{3,}|~{3,})([^\n]*)\n([\s\S]*?)\n\1[ \t]*$|^\\\[\n([\s\S]*?)\n\\\][ \t]*$|^\$\$\n([\s\S]*?)\n\$\$[ \t]*$/gm,
    (block, fence, language, code, formula, dollars) => {
      if (fence) {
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
