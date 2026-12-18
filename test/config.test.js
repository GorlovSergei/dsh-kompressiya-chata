import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  DCP_CONFIG_KEYS,
  BASIC_CONFIG_KEYS,
  PROTECTED_TOOLS,
  NOTICE_DEFAULT,
  RUNTIME_SETTABLE,
  splitConfig,
  resolveDcpConfig,
} from '../lib/config.js'

test('значения по умолчанию русские и совпадают с документацией', () => {
  const dcp = resolveDcpConfig()
  assert.equal(dcp.dedup, true)
  assert.equal(dcp.purgeErrors, true)
  assert.equal(dcp.maxItems, 10)
  assert.equal(dcp.maxItemChars, 200)
  assert.equal(dcp.maxSummaryTokens, 2048)
  assert.equal(dcp.language, 'ru')
  assert.equal(dcp.tokenEstimate, 'cjk')
  assert.deepEqual([...dcp.protectedTools], ['write', 'edit', 'apply_patch'])
  assert.equal(dcp.roundInterval, 50)
  assert.equal(dcp.notice, false)
  assert.equal(dcp.onModelSwitch, 'notice')
  assert.equal(dcp.modelSwitchMinTokens, 32768)
})

test('splitConfig разделяет ключи и отвергает неизвестные', () => {
  const { basic, dcp } = splitConfig({ thresholdRatio: 0.7, dedup: false, language: 'ru' })
  assert.deepEqual(basic, { thresholdRatio: 0.7 })
  assert.deepEqual(dcp, { dedup: false, language: 'ru' })
  assert.throws(() => splitConfig({ dedupx: 1 }), /неизвестный ключ/)
  assert.throws(() => splitConfig(null), /должна быть объектом/)
  assert.ok(BASIC_CONFIG_KEYS.includes('headroomTokens'))
  assert.ok(DCP_CONFIG_KEYS.includes('onModelSwitch'))
})

test('валидация значений понятна и строга', () => {
  assert.throws(() => resolveDcpConfig({ language: 'en' }), /только "ru"/)
  assert.throws(() => resolveDcpConfig({ language: 'zh' }), /только "ru"/)
  assert.throws(() => resolveDcpConfig({ dedup: 'yes' }), /dedup/)
  assert.throws(() => resolveDcpConfig({ maxItems: 0 }), /положительным целым/)
  assert.throws(() => resolveDcpConfig({ maxItems: 1.5 }), /положительным целым/)
  assert.throws(() => resolveDcpConfig({ roundInterval: -1 }), /неотрицательным целым/)
  assert.throws(() => resolveDcpConfig({ modelSwitchMinTokens: -1 }), /неотрицательным целым/)
  assert.throws(() => resolveDcpConfig({ tokenEstimate: 'auto' }), /cjk.*ascii/)
  assert.throws(() => resolveDcpConfig({ onModelSwitch: 'sometimes' }), /off.*notice.*auto/)
  assert.throws(() => resolveDcpConfig({ protectedTools: [''] }), /protectedTools/)
  assert.throws(() => resolveDcpConfig({ notice: 1 }), /notice/)
})

test('явные значения, включая пустой protectedTools, сохраняются', () => {
  const dcp = resolveDcpConfig({ protectedTools: [], dedup: false, maxItems: 3, onModelSwitch: 'off', tokenEstimate: 'ascii' })
  assert.deepEqual(dcp.protectedTools, [])
  assert.equal(dcp.dedup, false)
  assert.equal(dcp.maxItems, 3)
  assert.equal(dcp.onModelSwitch, 'off')
  assert.equal(dcp.tokenEstimate, 'ascii')
  assert.deepEqual(Object.keys(RUNTIME_SETTABLE).sort(), [
    'dedup', 'language', 'maxItemChars', 'maxItems', 'maxSummaryTokens', 'modelSwitchMinTokens',
    'notice', 'onModelSwitch', 'purgeErrors', 'roundInterval', 'thresholdRatio', 'tokenEstimate',
  ].sort())
})

test('константы защиты и уведомлений — единый источник истины', () => {
  assert.deepEqual(PROTECTED_TOOLS, ['write', 'edit', 'apply_patch'])
  assert.equal(NOTICE_DEFAULT, false)
  assert.ok(Object.isFrozen(PROTECTED_TOOLS))
})
