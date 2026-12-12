'use strict'

const { createHash } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

let version
hexo.extend.filter.register('before_generate', function () {
  const menu = this.theme.config.menu
  // The theme can supply the former guestbook under a localized label.
  for (const [label, item] of Object.entries(menu)) {
    if (typeof item === 'string' && item.split('||')[0].trim() === '/messageboard/') delete menu[label]
  }
  menu.Atlas = '/atlas/ || fas fa-project-diagram'
  menu.Lab = '/lab/ || fas fa-flask'
  const hash = createHash('sha256')
  for (const dir of ['js/kinetic', 'css']) {
    const folder = path.join(this.source_dir, dir)
    for (const file of fs.readdirSync(folder).filter(name => /\.(js|css)$/.test(name)).sort()) {
      hash.update(fs.readFileSync(path.join(folder, file)))
    }
  }
  for (const file of ['editorial-motion.js', 'echo-field.js']) {
    hash.update(fs.readFileSync(path.join(this.source_dir, 'js', file)))
  }
  version = hash.digest('hex').slice(0, 10)
})

hexo.extend.filter.register('after_render:html', function (html) {
  if (!html.includes('id="body-wrap"')) return html
  const plainNav = `<noscript><nav class="plain-nav" aria-label="Navigation"><a href="/">Home</a>
    <a href="/articles/">Articles</a><a href="/archives/">Archives</a><a href="/categories/">Categories</a>
    <a href="/tags/">Tags</a><a href="/atlas/">Atlas</a><a href="/lab/">Lab</a><a href="/link/">Links</a>
    </nav></noscript>`
  html = html.replace('<body>', '<body>' + plainNav)
    // Reuse the navigation emblem for the small sidebar avatar. Keep the
    // full-size social preview in Open Graph and Twitter metadata.
    .replace('<div class="avatar-img text-center"><img src="/img/modal-nodes-avatar.png"', '<div class="avatar-img text-center"><img src="/img/modal-nodes-icon.png"')
    .replace(/(src="\/js\/(?:editorial-motion|echo-field)\.js)\?v=[^"]*/g, '$1?v=' + version)
  if (!html.includes('src="/js/editorial-motion.js') && /class="profile-opening"|class="article-sort|class="archive-spread|class="topic-register/.test(html)) {
    html = html.replace('</body>', `<script defer src="/js/editorial-motion.js?v=${version}"></script></body>`)
  }
  const scripts = []
  const styles = []
  // These physical studies are wider than the original 3:2 topic thumbnails.
  html = html.replace(/<img\b[^>]*src="\/img\/illustrations\/kinetic\/[^>]*>/g,
    img => img.replace('width="480" height="320"', 'width="480" height="264"'))
  if (html.includes('class="profile-opening"')) scripts.push('profile')
  if (html.includes('class="topic-atlas-grid"')) scripts.push('plates')
  const instrument = html.match(/class="page type-(lab|atlas)" id="body-wrap"/)
  if (instrument) {
    scripts.push(instrument[1])
    styles.push('instruments')
  }
  if (html.includes('class="system-study"')) {
    scripts.push('systems')
    styles.push('instruments')
  }
  const links = styles.map(name => `<link rel="stylesheet" href="/css/${name}.css?v=${version}">`).join('')
  const modules = scripts.map(name => `<script type="module" src="/js/kinetic/${name}.js?v=${version}"></script>`).join('')
  return html.replace('</head>', links + '</head>').replace('</body>', modules + '</body>')
}, 35)
