'use strict'

const { readFileSync, readdirSync } = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { load } = require('js-yaml')
const { stripHTML, unescapeHTML } = require('hexo-util')
const visitor = require('../lib/visitor-map')

// Reuse the original public Valine client settings so existing threads retain their path.
const {
  appId,
  appKey,
  avatar,
  visitor: counter,
  serverURLs,
} = load(readFileSync(path.join(hexo.base_dir, 'themes/butterfly/_config.yml'), 'utf8')).valine
hexo.extend.helper.register('commentConfig', () =>
  JSON.stringify({ appId, appKey, avatar, visitor: counter, serverURLs: serverURLs || '' }),
)
hexo.extend.helper.register('visitorMap', () => visitor)
hexo.extend.helper.register('plainText', (s, length = 150) =>
  unescapeHTML(stripHTML(String(s || '')))
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, length),
)
hexo.extend.helper.register('linksFor', function (page) {
  const terms = this.articleTags(page.tags)
  const candidates = new Map()
  for (const tag of terms)
    for (const p of tag.posts.toArray()) {
      if (p.path === page.path || p.hidden || p.password || p.indexing === false) continue
      if (!candidates.has(p.path)) candidates.set(p.path, { post: p, tags: [] })
      candidates.get(p.path).tags.push(tag.name)
    }
  return [...candidates.values()]
    .sort((a, b) => b.tags.length - a.tags.length || b.post.date - a.post.date)
    .slice(0, 3)
})
// An older note has no front matter. Hexo otherwise derives a new URL on each checkout.
hexo.extend.filter.register(
  'before_post_render',
  (data) => {
    if (data.source === '_posts/RL中offline policy、off-policy.md') {
      data.date = data.date.clone().set({ year: 2025, month: 6, date: 21, hour: 12 })
      data.title = 'Value-Based RL中offline policy、off-policy、on-policy'
    }
  },
  1,
)
hexo.extend.filter.register('after_post_render', (post) => {
  if (!post.content) return
  // A broken local-only screenshot in the original manuscript must not trigger
  // a request containing the author's private filesystem path.
  post.content = post.content.replace(
    /<img\b[^>]*src="\/Users\/[^"]+"[^>]*>/g,
    '<span class="missing-figure">原稿中的本地图片暂不可用</span>',
  )
  post.content = post.content.replace(/<img\b(?![^>]*\sloading=)/gi, '<img loading="lazy"')
})
hexo.extend.generator.register('local-katex', function () {
  const dist = path.dirname(require.resolve('katex'))
  return ['katex.min.css', ...readdirSync(path.join(dist, 'fonts')).map((f) => 'fonts/' + f)].map(
    (f) => ({
      path: 'math/' + f,
      data: readFileSync(path.join(dist, f)),
    }),
  )
})
let version
hexo.extend.filter.register('before_generate', function () {
  const hash = createHash('sha256')
  for (const file of readdirSync(path.join(this.source_dir, 'polyphony')).sort()) {
    hash.update(readFileSync(path.join(this.source_dir, 'polyphony', file)))
  }
  version = hash.digest('hex').slice(0, 10)
})
hexo.extend.helper.register('assetUrl', (file) => '/polyphony/' + file + '?v=' + version)
hexo.extend.filter.register(
  'after_render:html',
  (html) => {
    if (!html.includes('data-polyphony')) return html
    if (html.includes('class="system-study"'))
      html = html
        .replace('</head>', '<link rel="stylesheet" href="/css/instruments.css"></head>')
        .replace('</body>', '<script type="module" src="/js/kinetic/systems.js"></script></body>')
    if (html.includes('class="katex"'))
      html = html.replace('</head>', '<link rel="stylesheet" href="/math/katex.min.css"></head>')
    return html
  },
  42,
)
// Third-party bundles must bypass the Markdown/front matter processor.
hexo.extend.generator.register('local-mermaid', function () {
  return ['mermaid.min.js', 'LICENSE'].map((file) => {
    const filename = 'vendor/mermaid/' + file
    return { path: filename, data: readFileSync(path.join(this.base_dir, filename)) }
  })
})
// Encode individual components once. The legacy URL helper misreads literal
// percent signs followed by Chinese text in a small number of imported slugs.
hexo.extend.helper.register(
  'articlePath',
  (post) => '/' + post.path.split('/').map(encodeURIComponent).join('/'),
)
