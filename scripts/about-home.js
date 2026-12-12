'use strict'

const articleIndex = 'articles/'

// Both the root and the historical /about/ URL render the same author profile.
hexo.extend.generator.register('author-home', function (locals) {
  const about = locals.pages.findOne({ source: 'about/index.md' })
  if (!about) throw new Error('Missing author profile at source/about/index.md')
  return { path: 'index.html', layout: ['page'], data: about }
})

hexo.extend.filter.register('after_init', function () {
  const index = this.extend.generator.get('index')
  this.extend.generator.register('index', async function (locals) {
    const pages = await index.call(this, locals)
    for (const page of pages) {
      if (page.data.current === 1) {
        page.path = articleIndex
        page.data.current_url = articleIndex
      } else if (page.data.prev === 1) {
        page.data.prev_link = articleIndex
      }
    }
    return pages
  })
})

hexo.extend.filter.register('before_generate', function () {
  const menu = this.theme.config.menu
  const articles = 'Articles || fas fa-book-open'
  if (!menu || !menu[articles]) return
  menu[articles] = { 'Latest articles': '/' + articleIndex + ' || fas fa-book-open', ...menu[articles] }
  // The site title and Home now take readers directly to About.
  if (menu.Home && menu.About?.split('||')[0].trim() === '/about/') delete menu.About
})

hexo.extend.filter.register('after_render:html', function (html) {
  if (!html.includes('class="profile-opening"')) return html
  const home = new URL(this.config.url).href.replace(/\/?$/, '/')
  return html
    .replace('<a class="profile-portrait"', `<div class="profile-field">
      <canvas width="900" height="540" aria-hidden="true"></canvas>
      <div class="field-caption"><a href="/lab/#terrain">Latent landscape ↗</a><button type="button" hidden>Pause</button></div>
    </div><a class="profile-portrait"`)
    .replace(/<img src="\/about\/portrait\.webp"[^>]+>/, tag => tag.replace('loading="lazy"', 'loading="eager" fetchpriority="high"'))
    .replace(/(<link rel="canonical" href=")[^"]*(")/, '$1' + home + '$2')
    .replace(/(<meta property="og:url" content=")[^"]*(")/, '$1' + home + '$2')
    .replace(/<a class="profile-contact"([^>]*>LinkedIn<\/a>)/,
      '<nav class="profile-contact" aria-label="Profile links"><a href="/articles/">Browse articles →</a><a href="/atlas/">Knowledge atlas</a><a$1</nav>')
}, 20)
