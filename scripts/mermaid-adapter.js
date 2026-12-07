'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { escapeHTML } = require('hexo-util')

// The Markdown filter emits raw Mermaid source. Preserve tags such as <br/>
// as text until Mermaid parses them. Butterfly tags already use this wrapper.
hexo.extend.filter.register('after_post_render', data => {
  if (!data.content) return
  data.content = data.content.replace(/<pre class="mermaid">([\s\S]*?)<\/pre>/g, (_, source) =>
    '<div class="mermaid-wrap"><pre class="mermaid-src" hidden>' + escapeHTML(source) + '</pre></div>')
})

let stylesheet, renderer
function asset (file) {
  const contents = fs.readFileSync(path.join(hexo.source_dir, file))
  const version = createHash('sha256').update(contents).digest('hex').slice(0, 12)
  return '/' + file + '?v=' + version
}
hexo.extend.filter.register('before_generate', () => {
  stylesheet = asset('css/article-diagrams.css')
  renderer = asset('js/article-diagrams.js')
})

hexo.extend.filter.register('after_render:html', html => {
  if (!html.includes('id="article-container"') || !/class="mermaid-wrap"|<code class="(?:language-)?mermaid"/.test(html)) return html
  return html
    .replace('</head>', '<link rel="stylesheet" href="' + stylesheet + '"></head>')
    .replace('</body>', '<script defer src="https://cdn.jsdelivr.net/npm/mermaid@11.8.0/dist/mermaid.min.js"></script><script defer src="' + renderer + '"></script></body>')
}, 20)
