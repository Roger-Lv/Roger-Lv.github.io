'use strict'

const topics = require('../lib/topics-en')
const months = ['January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December']

// The theme enumerates home_topics to build the four cover illustrations.
// Provide additional lookups to the directory without expanding that cover.
function namesFor (featured) {
  const names = { ...featured }
  const lookup = { ...featured }
  for (const [key, [name]] of Object.entries(topics)) {
    lookup[key] = name
    if (!Object.hasOwn(names, key)) Object.defineProperty(names, key, { value: name })
  }
  // The search index stores the author's original categories.
  Object.defineProperty(names, 'toJSON', { value: () => lookup })
  return names
}

let names
hexo.extend.filter.register('before_generate', function () {
  names = namesFor(this.theme.config.home_topics)
})

// Localize the theme, leaving post language, dates, feeds and taxonomy intact.
hexo.extend.filter.register('template_locals', function (locals) {
  const lang = ['en', 'default']
  const translate = this.theme.i18n._p(lang)
  const labels = {
    'post.created': 'Published', 'rightside.toc': 'Contents',
    'rightside.readmode_title': 'Reading mode', 'search.input_placeholder': 'Search articles',
    'search.load_data': 'Loading search index…', 'aside.card_toc': 'Contents'
  }
  locals.__ = this.theme.i18n.__(lang)
  locals._p = (key, ...args) => labels[key] || translate(key, ...args)
  locals.theme = {
    ...locals.theme,
    home_topics: names,
    index_img_alt: 'Two waves disperse into grains above a tracing of their cross section.',
    subtitle: { ...locals.theme.subtitle, sub: ['I work on AI infrastructure and agent systems.'] }
  }
  const key = locals.page.category
  const plates = locals.site.data?.topic_plates
  if (key && topics[key] && plates?.[key]) {
    const [, description, alt] = topics[key]
    const localized = { ...plates, [key]: { ...plates[key], description, alt } }
    locals.site = { ...locals.site, data: { ...locals.site.data, topic_plates: localized } }
  }
  return locals
}, 35)

// The customized Butterfly partials also contain a few literal labels.
// Match their surrounding markup, never a phrase in a manuscript.
hexo.extend.filter.register('after_render:html', html => {
  if (!html.includes('id="body-wrap"')) return html
  if (!html.includes('id="post-info"')) {
    html = html.replace('<html lang="zh-CN"', '<html lang="en"')
      .replace(/<h1 id="site-title">Motion Laboratory<\/h1>/, '<h1 id="site-title"><em>Motion</em> Laboratory</h1>')
      .replace('<h1 id="site-title">All topics</h1>', '<h1 id="site-title"><em>All</em> topics</h1>')
      .replace('<h1 id="site-title">Zhongrenjie (Roger) Lyu</h1>', '<h1 id="site-title">Zhongrenjie <em>(Roger)</em> Lyu</h1>')
      .replace('placeholder="名称、缩写或英文名"', 'placeholder="Name or abbreviation"')
      .replace(/(<div class="article-sort-title">)(\d+) 篇文章<\/div>/g,
        (_, start, n) => start + n + (n === '1' ? ' article' : ' articles') + '</div>')
      .replace(/(href="\/archives\/\d+\/\d+\/">)(\d{4}) 年 (\d+) 月<\/a>/g,
        (_, start, year, month) => start + months[month - 1] + ' ' + year + '</a>')
      .replace('aria-label="文章列表分页"', 'aria-label="Article pages"')
      .replace(/aria-label="第 (\d+) 页，共 (\d+) 页"/, 'aria-label="Page $1 of $2"')
      .replace('>← 上一页</a>', '>← Previous</a>')
      .replace('>下一页 →</a>', '>Next →</a>')
  }
  return html
    .replace('aria-label="切换明暗主题">切换主题</button>', 'aria-label="Switch color theme">Switch theme</button>')
    .replace('href="#body-wrap">返回顶部 ↑</a>', 'href="#body-wrap">Back to top ↑</a>')
    .replace('aria-label="前后篇文章"', 'aria-label="Adjacent articles"')
    .replace('class="post-share"><summary>分享文章</summary>', 'class="post-share"><summary>Share article</summary>')
}, 52)
