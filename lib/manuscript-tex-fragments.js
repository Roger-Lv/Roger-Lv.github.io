'use strict'

// Pandoc may split one equation across raw TeX spans and escaped Markdown.
// Decode only the math regions opted into by the manuscript.
function tex(source) {
  const expression = source.replace(/`([^`]+)`\{=tex\}|\\([_^<>\[\]])|\*|%/g,
    (token, raw, escaped) => raw ?? escaped ?? (token === '*' ? '_' : '\\%'))
  return expression.replace(/^\{([^{}]*,[^{}]*)\}(?=\s*\\xrightarrow)/, '\\{$1\\}')
}

module.exports = function restoreMath(markdown) {
  const regions = /^(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1[ \t]*$|^\\\[(?=\s)([\s\S]*?)\\\][ \t]*(?=\n[ \t]*\n|\s*$)|\(((?:[^()\n]|\([^()\n]*\))*)\)/gm
  return markdown.replace(regions, (region, fence, display, inline) => {
    if (fence) return region
    if (display !== undefined) return '$$\n' + tex(display.trim()) + '\n$$'
    if (inline.includes('`{=tex}') || /^[A-Za-z](?:$|[_^\\][\w\\{}<>,^+-]*$)/.test(inline)) {
      return '\\(' + tex(inline) + '\\)'
    }
    return region
  })
}
