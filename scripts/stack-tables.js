'use strict'

const { escapeHTML } = require('hexo-util')
const { decodeHTML } = require('entities')

// Only ordinary Markdown tables with one header row. Leave syntax highlighting alone.
hexo.extend.filter.register('after_post_render', post => {
  if (!post.stack_tables) return
  post.content = post.content.replace(/<table>\s*<thead>([\s\S]*?)<\/thead>\s*<tbody>([\s\S]*?)<\/tbody>\s*<\/table>/g, (table, head, body) => {
    const labels = Array.from(head.matchAll(/<th\b[^>]*>(.*?)<\/th>/g),
      m => escapeHTML(decodeHTML(m[1].replace(/<[^>]+>/g, ''))))
    if (labels.length < 2 || /\b(?:colspan|rowspan)=/.test(table)) return table
    const rows = body.replace(/<tr>([\s\S]*?)<\/tr>/g, (row, cells) => {
      let i = 0
      const labeled = cells.replace(/<td\b/g, () => '<td data-label="' + labels[i++] + '"')
      return i === labels.length ? '<tr>' + labeled + '</tr>' : row
    })
    return '<table class="stack-table"><thead>' + head + '</thead><tbody>' + rows + '</tbody></table>'
  })
}, 30)

hexo.extend.filter.register('after_render:html', html => {
  if (!html.includes('<table class="stack-table">')) return html
  return html.replace('</head>', '<link rel="stylesheet" href="/css/posts/stack-table.css"></head>')
})
