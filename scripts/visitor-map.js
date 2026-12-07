'use strict'
const { addVisitorMap } = require('../lib/visitor-map')
hexo.extend.filter.register('after_render:html', addVisitorMap, 25)
