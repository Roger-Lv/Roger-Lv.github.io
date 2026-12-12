'use strict'

// Load the alternate portrait only on the two routes that own the photograph.
const path = require('node:path')
const fs = require('node:fs')
const { createHash } = require('node:crypto')
let revision
hexo.extend.filter.register('before_generate', function () {
  const hash = createHash('sha256')
  for (const name of [
    'stage.css',
    'stage.js',
    'features.js',
    'light.js',
    'silicon-portrait.webp',
    'eclipse.webp',
  ]) {
    hash.update(fs.readFileSync(path.join(this.source_dir, 'about/arrival', name)))
  }
  revision = '?v=' + hash.digest('hex').slice(0, 12)
})

hexo.extend.filter.register(
  'after_render:html',
  (html) => {
    if (!html.includes('class="profile-portrait"') || !html.includes('class="profile-opening"'))
      return html
    return html
      .replace(
        '</head>',
        '<link rel="stylesheet" href="/about/arrival/stage.css' + revision + '"></head>',
      )
      .replace(
        '</body>',
        '<script type="module" src="/about/arrival/stage.js' + revision + '"></script></body>',
      )
  },
  65,
)
