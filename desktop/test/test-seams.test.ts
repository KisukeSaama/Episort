import assert from 'node:assert/strict'
import test from 'node:test'
import { testDialogAnswer, testSeamsEnabled } from '../main/test-seams.ts'

test('test seams are on in development runs whatever the metadata', () => {
    assert.equal(testSeamsEnabled({ packaged: false, metadata: null }), true)
    assert.equal(testSeamsEnabled({ packaged: false, metadata: { name: 'episort' } }), true)
})

test('a packaged build honours test seams only when its own package.json marks the smoke twin', () => {
    assert.equal(testSeamsEnabled({ packaged: true, metadata: { name: 'episort', episortSmokeBuild: true } }), true)
    assert.equal(testSeamsEnabled({ packaged: true, metadata: { name: 'episort', episortSmokeBuild: 'true' } }), true)
    for (const metadata of [null, undefined, 'episortSmokeBuild', [], { name: 'episort' }, { episortSmokeBuild: false }, { episortSmokeBuild: 1 },
        { episortSmokeBuild: 'yes' }, { episortSmokeBuild: {} }]) {
        assert.equal(testSeamsEnabled({ packaged: true, metadata }), false, JSON.stringify(metadata))
    }
})

test('the scripted dialog answer is ignored when the seams are off, even with the variable set', () => {
    assert.equal(testDialogAnswer(false, { EPISORT_TEST_DIALOG_ANSWER: 'confirm' }), null)
    assert.equal(testDialogAnswer(false, { EPISORT_TEST_DIALOG_ANSWER: 'cancel' }), null)
    // A release build never reads the environment to decide whether it is a test build.
    const release = testSeamsEnabled({ packaged: true, metadata: { name: 'episort' } })
    assert.equal(testDialogAnswer(release, { EPISORT_TEST_DIALOG_ANSWER: 'confirm', episortSmokeBuild: 'true' }), null)
})

test('only the two known answers are scripted', () => {
    assert.equal(testDialogAnswer(true, { EPISORT_TEST_DIALOG_ANSWER: 'confirm' }), 'confirm')
    assert.equal(testDialogAnswer(true, { EPISORT_TEST_DIALOG_ANSWER: 'cancel' }), 'cancel')
    assert.equal(testDialogAnswer(true, {}), null)
    assert.equal(testDialogAnswer(true, { EPISORT_TEST_DIALOG_ANSWER: 'CONFIRM' }), null)
    assert.equal(testDialogAnswer(true, { EPISORT_TEST_DIALOG_ANSWER: '1' }), null)
})
