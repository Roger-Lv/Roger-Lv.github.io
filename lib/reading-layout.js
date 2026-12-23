'use strict'

// An inline box keeps a named protocol together while still allowing very narrow
// screens or enlarged text to wrap inside the box when necessary.
const technicalTerms = /\b(?:Simple\s*\/\s*LL Protocol|Ring AllReduce|GPUDirect RDMA|Kata Containers|KV Cache|GPU Operator|AI Infrastructure|Cloud Native)\b/gi

function typesetTitle (element, start, inner, end, layout) {
  if (inner.includes('class="technical-term"') || inner.includes('class="title-subject"')) return element
  // Fit an explicitly separated Chinese question to the narrowest mobile column.
  // Each full-width glyph occupies one em. Let long questions wrap at the size floor.
  const questionLine = layout === 'headline' && /^<span class="title-phrase">(\p{Script=Han}+？)<\/span>/u.exec(inner)
  if (questionLine) {
    const limit = (86 / Array.from(questionLine[1]).length).toFixed(2)
    inner = inner.replace(/<span class="title-phrase">/g,
      '<span class="title-phrase" style="font-size:min(1em,max(1.25rem,' + limit + 'vw))">')
  }
  // An author's explicit phrase break takes precedence over an inferred subtitle.
  if (layout === 'headline' && !inner.includes('<')) {
    // Treat an environment variable as one term. Allow fallback breaks at
    // underscores for narrow viewports and keep the explanation on its own line.
    const variable = /^(从 [A-Z][A-Z0-9_]{18,})( 到 \w+\(\d+\))：(.+)$/u.exec(inner)
    if (variable) {
      const name = variable[1].replace(/_/g, '_<wbr>')
      return start + '<span class="title-subject" style="font-size:min(1em,5.15vw)">' +
        '<span class="technical-term">' + name + '</span> <span class="technical-term">' + variable[2].trim() + '</span>' +
        '<span class="title-stop">：</span></span><span class="title-deck">' + variable[3] + '</span>' + end
    }
    const parts = /^([^：]{2,22})(：)([^：]{12,})$/u.exec(inner)
    if (parts) inner = '<span class="title-subject">' + parts[1] + '<span class="title-stop">' + parts[2] + '</span></span><span class="title-deck">' + parts[3] + '</span>'
  } else if (layout === 'index' && !inner.includes('<')) {
    // In the index, a self-contained question can carry the link on its own.
    // The anchor's title and the article page retain the full published title.
    const question = /^(.{8,}？)(?:从|沿着).+$/u.exec(inner)
    if (question) inner = question[1]
  }
  const text = inner.split(/(<[^>]+>)/g).map(part =>
    part.startsWith('<') ? part : part.replace(technicalTerms, '<span class="technical-term">$&</span>')
  ).join('')
  return start + text + end
}

function groupDates (markup, created, publishedDay, updated, updatedDay) {
  const dates = publishedDay === updatedDay ? [created] : [created, updated]
  return '<span class="post-meta-date">' + dates.map(date => '<span class="edition-date">' + date + '</span>').join('') + '</span>'
}

// Shorten only revisions whose permanent commit links are present in the same
// opening note. Leave command examples, checksums and unlinked identifiers intact.
function sourceNote (paragraph) {
  const commits = new Set(Array.from(paragraph.matchAll(/href="https:\/\/github\.com\/[^"/]+\/[^"/]+\/commit\/([\da-f]{40})"/g), match => match[1]))
  if (!commits.size) return paragraph
  const compact = paragraph.replace(/<code>([\da-f]{40})<\/code>/g, (element, hash) =>
    commits.has(hash) ? '<code title="' + hash + '">' + hash.slice(0, 10) + '</code>' : element
  )
  return compact === paragraph ? paragraph : compact.replace('<p>', '<p class="edition-source-note">')
}

function readingLayout (html, scriptUrl) {
  const home = html.includes('class="recent-post-item lead-article"')
  let firstTitle = true
  html = html.replace(/(<a\b[^>]*\bclass="article-title"[^>]*>)([\s\S]*?)(<\/a>)/g, (element, start, inner, end) => {
    const layout = home ? (firstTitle ? 'headline' : 'index') : 'plain'
    firstTitle = false
    return typesetTitle(element, start, inner, end, layout)
  })
  if (!html.includes('id="post-info"')) return html
  html = html.replace(/(<h1 class="post-title">)([\s\S]*?)(<\/h1>)/, (element, start, inner, end) =>
    typesetTitle(element, start, inner, end, 'headline'))
  html = html.replace(/<span class="post-meta-date">((?:<i\b[^>]*><\/i>)?<span class="post-meta-label">[^<]*<\/span><time class="post-meta-date-created"[^>]*>([^<]+)<\/time>)<span class="post-meta-separator">\|<\/span>((?:<i\b[^>]*><\/i>)?<span class="post-meta-label">[^<]*<\/span><time class="post-meta-date-updated"[^>]*>([^<]+)<\/time>)<\/span>/, groupDates)
  html = html.replace(/(<article\b[^>]*\bid="article-container"[^>]*>)([\s\S]*?)(?=<h[1-6]\b|<\/article>)/, (whole, start, introduction) =>
    start + introduction.replace(/<p>[\s\S]*?<\/p>/g, sourceNote)
  )
  if (!html.includes('src="/js/reading-navigation.js?')) {
    html = html.replace('</body>', '<script defer src="' + scriptUrl + '"></script></body>')
  }
  return html
}

module.exports = readingLayout
