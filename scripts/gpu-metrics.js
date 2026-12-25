'use strict'

// The original manuscript pointed to a separate HTML demo. Keep its three
// fragment names so each experiment can be opened and shared independently.
const labs = new Map([
  ['decode-mbu', '单卡解码 · 8 条请求，4K 历史，10 ms 一步，MBU 约 54.6%。'],
  ['sm-activity-lab', 'SM 活动 · 2 个 SM 全程活跃，或 8 个 SM 活跃四分之一时长，SM Active 都是 25%。'],
  ['mfu-tfu-lab', '8 卡训练 · 重计算使示例 MFU 从 42.45% 降到 31.84%，TFU 保持 45.08%。']
])

hexo.extend.filter.register('before_post_render', post => {
  if (!post.gpu_metrics_labs) return
  for (const id of labs.keys()) {
    post.content = post.content.replace('./DCGM_MFU_MBU_BLOG.html#' + id, '#' + id)
  }
}, 10)

// Keep the widget markup out of summaries, the contents list and search results.
hexo.extend.filter.register('after_render:html', html => {
  if (!html.includes('id="article-container"') || !html.includes('href="#decode-mbu"')) return html
  for (const [id, fallback] of labs) {
    const start = html.indexOf('href="#' + id + '"')
    const end = html.indexOf('</p>', start)
    if (start === -1 || end === -1) continue
    const widget = '<gpu-metrics id="' + id + '" tabindex="-1">' + fallback + '</gpu-metrics>'
    html = html.slice(0, end + 4) + widget + html.slice(end + 4)
  }
  html = html.replace('</head>', '<link rel="stylesheet" href="/css/posts/gpu-readings.css"></head>')
  return html.replace('</body>', '<script defer src="/js/gpu-metrics.js"></script></body>')
}, 30)
