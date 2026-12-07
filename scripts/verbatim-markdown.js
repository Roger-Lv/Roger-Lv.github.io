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

hexo.extend.filter.register('markdown-it:renderer', parser => {
  if (!parser.core.ruler.getRules('').includes(keepPunctuation)) {
    parser.core.ruler.before('normalize', 'verbatim-punctuation', keepPunctuation)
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

  const heading = '# ' + post.title + '\n'
  if (post.content.startsWith(heading)) post.content = post.content.slice(heading.length)

  // Match whole fences first so a formula written inside an example stays literal.
  post.content = post.content.replace(
    /^(`{3,}|~{3,})([^\n]*)\n([\s\S]*?)\n\1[ \t]*$|^\\\[\n([\s\S]*?)\n\\\][ \t]*$/gm,
    (block, fence, language, code, formula) => {
      if (fence) {
        if (language.trim() !== 'text') return block
        const diagram = highlight(code, { lang: 'plaintext', stripIndent: false, gutter: false })
        return '<hexoPostRenderCodeBlock>' + diagram + '</hexoPostRenderCodeBlock>'
      }
      const math = katex.renderToString(formula, { displayMode: true, output: 'mathml', strict: false })
      return '<div>' + math.slice(math.indexOf('<math'), math.lastIndexOf('</math>') + 7) + '</div>'
    }
  )
}, 5)
