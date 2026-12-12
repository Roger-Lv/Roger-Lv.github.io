'use strict'

hexo.extend.helper.register('articleThumbnail', function (post) {
  return post.thumbnail ?? this.site.data.article_thumbnails?.[post.slug]
})
