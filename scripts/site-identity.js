'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')

const readingLayout = require('../lib/reading-layout')
let navigationUrl
let stylesheetVersion
hexo.extend.filter.register('before_generate', () => {
  const navigation = fs.readFileSync(path.join(hexo.source_dir, 'js/reading-navigation.js'))
  navigationUrl = '/js/reading-navigation.js?v=' + createHash('sha256').update(navigation).digest('hex').slice(0, 12)
  const css = fs.readFileSync(path.join(hexo.source_dir, 'css/custom.css'))
  stylesheetVersion = createHash('sha256').update(css).digest('hex').slice(0, 12)
})

// Butterfly defers unconfigured images. The navigation emblem should also work
// with JavaScript disabled. Its adjacent wordmark supplies the home link's name.
hexo.extend.filter.register('after_render:html', html => html
  .replace('<p class="profile-experience"></p>', '')
  .replace(/href="\/css\/custom\.css(?:\?v=[^"]*)?"/g, `href="/css/custom.css?v=${stylesheetVersion}"`)
  .replace(/<img\b[^>]*\bclass="site-icon"[^>]*>/g, tag => tag
    .replace(/\s+alt="[^"]*"/, ' alt=""')
    .replace(/\s+loading="[^"]*"/, '')
    .replace('<img ', '<img loading="eager" ')
  ), 5)

hexo.extend.filter.register('after_render:html', html => readingLayout(html, navigationUrl), 10)
