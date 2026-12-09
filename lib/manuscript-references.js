'use strict'

// Manuscripts with a numbered bibliography keep the notes where the author put them.
// Leave fenced examples, inline code and references without definitions untouched.
module.exports = function linkReferences (markdown) {
  const pattern = /^(?:`{3,}|~{3,})[^\n]*\n[\s\S]*?^(?:`{3,}|~{3,})[ \t]*$|(`+)[^\n]*?\1|^\[\^([\w-]+)\]:[ \t]+([^\n]+)|\[\^([\w-]+)\]/gm
  const notes = new Map()
  for (const match of markdown.matchAll(pattern)) {
    if (match[2]) notes.set(match[2], { number: notes.size + 1, count: 0 })
  }
  const linked = markdown.replace(pattern, (part, code, definition, text, label) => {
    const note = notes.get(label)
    if (!note) return part
    note.count++
    return '<sup class="footnote-ref"><a id="fnref-' + label + '-' + note.count +
      '" href="#fn-' + label + '">[' + note.number + ']</a></sup>'
  })
  return linked.replace(pattern, (part, code, definition, text) => {
    const note = notes.get(definition)
    if (!note) return part
    const backlinks = Array.from({ length: note.count }, (_, index) => {
      const n = index + 1
      return '<a href="#fnref-' + definition + '-' + n + '" aria-label="返回第 ' +
        note.number + ' 条参考资料的第 ' + n + ' 处引用">↩' + (note.count > 1 ? n : '') + '</a>'
    })
    return note.number + '. <span id="fn-' + definition + '"></span>' + text + ' ' + backlinks.join(' ')
  })
}
