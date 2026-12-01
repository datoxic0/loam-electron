'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { normalizeReviewPasses, buildReviewPrompt, isExplicitFinalAnswer, cleanFinalAnswer } = require('../src/reasoning.cjs')

test('TEST-029 bounds selectable prompt-level review passes', () => {
  assert.equal(normalizeReviewPasses('1'), 1)
  assert.equal(normalizeReviewPasses(3), 3)
  assert.throws(() => normalizeReviewPasses(0), /integer from 1 to 3/)
  assert.throws(() => normalizeReviewPasses(4), /integer from 1 to 3/)
})

test('TEST-029 carries the original request and draft into a concise review prompt', () => {
  const prompt = buildReviewPrompt('Explain this change.', 'It changes two files.', 2, 3)
  assert.match(prompt, /Original request:\nExplain this change\./)
  assert.match(prompt, /Previous answer:\nIt changes two files\./)
  assert.match(prompt, /Return only the improved final answer/)
})

test('TEST-029 detects and strips the optional final answer marker', () => {
  assert.equal(isExplicitFinalAnswer('FINAL ANSWER: 42'), true)
  assert.equal(isExplicitFinalAnswer('still thinking'), false)
  assert.equal(cleanFinalAnswer('FINAL ANSWER:\n42'), '42')
  assert.equal(cleanFinalAnswer('42'), '42')
})
