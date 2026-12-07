'use strict'

const { createHash } = require('node:crypto')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const portfolio = require('../lib/portfolio')

hexo.extend.tag.register('selected_writing', portfolio.selectedList)
hexo.extend.tag.register('engineering_cases', portfolio.workList)
let cssUrl
hexo.extend.filter.register('before_generate', () => {
  const css = readFileSync(join(hexo.source_dir, 'css/portfolio.css'))
  cssUrl = '/css/portfolio.css?v=' + createHash('sha256').update(css).digest('hex').slice(0, 12)
})
hexo.extend.filter.register('after_render:html', html => portfolio.enhance(html, cssUrl), 15)
