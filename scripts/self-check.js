'use strict'

const { escapeHTML } = require('hexo-util')

// The article supplies each question and its option-specific explanations in front matter.
hexo.extend.tag.register('self_check', function ([key]) {
  const quiz = this.quizzes?.[key]
  if (!quiz || !/^[a-z][a-z0-9-]*$/.test(key)) throw new Error('Unknown article quiz: ' + key)
  const { question, type, choices } = quiz
  if (!question || !type || !Array.isArray(choices) || choices.length < 2 ||
      choices.filter(choice => choice.correct === true).length !== 1) {
    throw new Error('A quiz needs a question, choices and one correct answer: ' + key)
  }
  const group = 'quiz-' + key
  const options = choices.map(({ answer, explanation, correct }, index) => {
    if (!answer || !explanation) throw new Error('An answer needs an explanation: ' + key)
    const id = group + '-' + index
    return '<div class="quiz-option"><input type="radio" id="' + id + '" name="' + group +
      '"><label for="' + id + '">' + escapeHTML(answer) + '</label>' +
      '<div class="quiz-feedback" aria-live="polite"><p><strong>' +
      (correct ? '答对了。' : '再想一想。') + '</strong>' + escapeHTML(explanation) +
      '</p></div></div>'
  }).join('')
  return '<fieldset class="post-quiz"><legend><span class="quiz-type">' + escapeHTML(type) +
    '</span>' + escapeHTML(question) + '</legend>' + options + '</fieldset>'
})

hexo.extend.filter.register('after_render:html', function (html) {
  if (!html.includes('<fieldset class="post-quiz">')) return html
  return html.replace('</head>', '<link rel="stylesheet" href="/css/post-quiz.css"></head>')
})
