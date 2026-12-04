'use strict'

const { highlight } = require('hexo-util')
const katex = require('katex')

// Imported manuscripts keep their original Markdown, including the cover title.
hexo.extend.filter.register('before_post_render', post => {
  if (!post.verbatim_markdown) return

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
