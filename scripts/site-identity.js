'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')

let stylesheetVersion
hexo.extend.filter.register('before_generate', () => {
  const css = fs.readFileSync(path.join(hexo.source_dir, 'css/custom.css'))
  stylesheetVersion = createHash('sha256').update(css).digest('hex').slice(0, 12)
})

// Butterfly defers unconfigured images. The navigation emblem should also work
// with JavaScript disabled. Its adjacent wordmark supplies the home link's name.
hexo.extend.filter.register('after_render:html', html => html
  .replace(/href="\/css\/custom\.css(?:\?v=[^"]*)?"/g, `href="/css/custom.css?v=${stylesheetVersion}"`)
  .replace(/<img\b[^>]*\bclass="site-icon"[^>]*>/g, tag => tag
    .replace(/\s+alt="[^"]*"/, ' alt=""')
    .replace(/\s+loading="[^"]*"/, '')
    .replace('<img ', '<img loading="eager" ')
  ), 5)
