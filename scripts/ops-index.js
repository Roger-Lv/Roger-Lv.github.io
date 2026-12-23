'use strict'

// Keep the Markdown table intact. Only opted-in guides link the last column to numbered chapters.
hexo.extend.filter.register('after_post_render', post => {
  if (!post.ops_index) return
  const targets = new Map()
  for (const [, id, number] of post.content.matchAll(/<h2 id="((\d+)-[^"]+)"/g)) {
    targets.set(number, id)
  }
  post.content = post.content.replace(/<table>([\s\S]*?)<\/table>/, (table, rows) => {
    if (!rows.includes('<th>章节</th>')) return table
    const body = rows.replace(/<td>(\d+(?:、\d+)*)<\/td>(?=\s*<\/tr>)/g, cell => cell.replace(/\d+/g, number => {
      const id = targets.get(number)
      if (!id) return number
      return '<a aria-label="跳到第 ' + number + ' 章" href="#' + id + '">' + number + '</a>'
    }))
    return '<table class="ops-index">' + body + '</table>'
  })
}, 30)

hexo.extend.filter.register('after_render:html', html => {
  if (!html.includes('<table class="ops-index">')) return html
  return html.replace('</head>', '<link rel="stylesheet" href="/css/posts/ops-index.css"></head>')
})
