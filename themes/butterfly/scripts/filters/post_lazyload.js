/**
 * Butterfly
 * lazyload
 * replace src to data-lazy-src
 */

'use strict'

const urlFor = require('hexo-util').url_for.bind(hexo)

const lazyload = htmlContent => {
  // Respect an author's explicit loading strategy, including native lazy loading.
  const unconfiguredImage = /<img\b(?![^>]*\sloading\s*=)[^>]*>/gi
  if (hexo.theme.config.lazyload.native) {
    return htmlContent.replace(unconfiguredImage, tag => tag.replace(/\s*\/?>$/, ' loading="lazy">'))
  }

  const bg = hexo.theme.config.lazyload.placeholder ? urlFor(hexo.theme.config.lazyload.placeholder) : 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'
  return htmlContent.replace(unconfiguredImage, tag => tag.replace(/\ssrc=/i, ` src="${bg}" data-lazy-src=`))
}

hexo.extend.filter.register('after_render:html', data => {
  const { enable, field } = hexo.theme.config.lazyload
  if (!enable || field !== 'site') return
  return lazyload(data)
})

hexo.extend.filter.register('after_post_render', data => {
  const { enable, field } = hexo.theme.config.lazyload
  if (!enable || field !== 'post') return
  data.content = lazyload(data.content)
  return data
})
