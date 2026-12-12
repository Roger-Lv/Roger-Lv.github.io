'use strict'

const articleIndex = 'articles/'

// Keep the historical article paginator separate from the new landing page.
hexo.extend.generator.register('author-home', function (locals) {
  const about = locals.pages.findOne({ source: 'about/index.md' })
  if (!about) throw new Error('Missing author profile at source/about/index.md')
  return [
    {
      path: 'index.html',
      layout: 'index',
      data: { type: 'home', profile: about.profile, description: about.description },
    },
    // Preserve old bookmarks, including links to individual projects.
    {
      path: 'research/index.html',
      data: `<!doctype html><html lang="en"><head><meta charset="utf-8">
        <title>Projects · Roger Lyu</title>
        <link rel="canonical" href="${new URL('/about/', this.config.url).href}">
        <script>location.replace('/about/' + (location.hash || '#5-Projects'))</script>
        <noscript><meta http-equiv="refresh" content="0;url=/about/#5-Projects"></noscript>
        </head><body><a href="/about/#5-Projects">Projects</a></body></html>`,
    },
    {
      path: 'lab/index.html',
      data: `<!doctype html><html lang="en"><head><meta charset="utf-8">
        <title>Knowledge Atlas · Roger Lyu</title>
        <link rel="canonical" href="${new URL('/atlas/', this.config.url).href}">
        <meta http-equiv="refresh" content="0;url=/atlas/">
        </head><body><a href="/atlas/">Knowledge Atlas</a></body></html>`,
    },
    { path: 'search/index.html', layout: 'index', data: { type: 'search', title: 'Search' } },
    { path: 'visitor-map/index.html', layout: 'index', data: { type: 'visitor-map', title: 'Visitor map' } },
    { path: '404.html', layout: 'index', data: { type: '404', title: '404' } },
  ]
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
