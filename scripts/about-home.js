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
    ...['research', 'search', 'visitor-map'].map((type, i) => ({
      path: type + '/index.html',
      layout: 'index',
      data: {
        title: ['Research & projects', 'Search', 'Visitor map'][i],
        type,
        content:
          type === 'research' ? about.content.slice(about.content.indexOf('<h2 id="5-Projects"')) : '',
      },
    })),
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
