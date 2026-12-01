'use strict'

const MAX_REVIEW_PASSES = 3

function normalizeReviewPasses(value) {
  const passes = Number(value)
  if (!Number.isInteger(passes) || passes < 1 || passes > MAX_REVIEW_PASSES) {
    throw new Error(`Review passes must be an integer from 1 to ${MAX_REVIEW_PASSES}.`)
  }
  return passes
}

function buildReviewPrompt(originalPrompt, previousAnswer, passNumber, totalPasses) {
  return [
    `Review pass ${passNumber} of ${totalPasses}.`,
    `Original request:\n${String(originalPrompt || '').trim()}`,
    `Previous answer:\n${String(previousAnswer || '').trim()}`,
    'Check the previous answer for factual errors, missed requirements, and unsupported claims. If it is correct, keep it concise. If it needs correction, fix it. Return only the improved final answer; do not narrate this review.',
  ].join('\n\n')
}

function isExplicitFinalAnswer(text) {
  return /(?:^|\n)\s*FINAL ANSWER\s*:/i.test(String(text || ''))
}

function cleanFinalAnswer(text) {
  return String(text || '').replace(/^[\s\S]*?FINAL ANSWER\s*:\s*/i, '').trim()
}

module.exports = { MAX_REVIEW_PASSES, normalizeReviewPasses, buildReviewPrompt, isExplicitFinalAnswer, cleanFinalAnswer }
