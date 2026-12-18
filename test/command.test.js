import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ManualCompactionError } from '@deepseek-ai/dsh-compaction'
import { executeKompressiya } from '../lib/command.js'

function mockEngine() {
  return {
    dcp: {
      dedup: true, purgeErrors: true, maxItems: 10, maxItemChars: 200, maxSummaryTokens: 2048,
      language: 'ru', tokenEstimate: 'cjk', protectedTools: [], roundInterval: 50,
      notice: true, onModelSwitch: 'notice', modelSwitchMinTokens: 32768,
    },
    config: Object.freeze({ thresholdRatio: 0.8, retainRatio: 0.16, auto: true }),
    dcpStats: { compactions: 2, shadowedTokens: 1234, lastAt: null },
    pluginPath: '/x/dsh-kompressiya-chata/lib/index.js',
    sessionStatsOverview: () => [],
  }
}

const invocation = (rawInput, extra = {}) => ({
  rawInput, agent: {}, signal: new AbortController().signal, commandId: 'cmd1', ...extra,
})
const identityCtx = () => ({ compaction: { compactNow: async () => null } })

test('/compress без аргументов сжимает, русские синонимы ведут туда же', async () => {
  const ok = { shadowedSeqs: [1, 2], shadowedTokenCount: 321, summarySeq: 7 }
  for (const input of ['', 'сжать', 'compact', '   сжать   ']) {
    const result = await executeKompressiya({ compaction: { compactNow: async () => ok } }, invocation(input), mockEngine(), '1.2.3')
    assert.equal(result.kind, 'success')
    assert.ok(result.text.includes('элементов истории: 2'))
    assert.ok(result.text.includes('без вызова ИИ'))
    assert.equal(result.sourceEventSeq, 7)
  }
  const empty = await executeKompressiya(identityCtx(), invocation(''), mockEngine(), '1.2.3')
  assert.equal(empty.kind, 'success')
  assert.ok(empty.text.includes('Подходящей для сжатия истории пока нет'))
})

test('/compress состояние показывает русский блок состояния', async () => {
  const result = await executeKompressiya(identityCtx(), invocation('состояние'), mockEngine(), '1.2.3')
  assert.equal(result.kind, 'success')
  assert.ok(result.text.includes('Компрессия чата 1.2.3'))
  assert.ok(result.text.includes('вызовов ИИ для сводки: 0'))
  assert.ok(result.text.includes('dedup=true'))
  assert.ok(result.text.includes('language=ru'))
  assert.ok(result.text.includes('thresholdRatio=0.8'))
  assert.ok(result.text.includes('сжатий: 2'))
  assert.ok(result.text.includes('~1234 ток.'))
  const statusAlias = await executeKompressiya(identityCtx(), invocation('status'), mockEngine(), '1.2.3')
  assert.equal(statusAlias.kind, 'success')
})

test('/compress состояние: обзор по сеансам, лимит 10 и «ещё +N»', async () => {
  const engine = mockEngine()
  engine.sessionStatsOverview = () => [
    { id: 'top', compactions: 2, shadowedTokens: 444 },
    { id: 'child', compactions: 1, shadowedTokens: 22 },
  ]
  let result = await executeKompressiya(identityCtx(), invocation('статус'), engine, '1.2.3')
  assert.ok(result.text.includes('по сеансам: top (сжатий: 2, ~444 ток.), child (сжатий: 1, ~22 ток.)'))

  engine.sessionStatsOverview = () => Array.from({ length: 11 }, (_, i) => ({
    id: `session-${i + 1}`, compactions: 1, shadowedTokens: 10,
  }))
  result = await executeKompressiya(identityCtx(), invocation('состояние'), engine, '1.2.3')
  assert.ok(result.text.includes('session-1'))
  assert.ok(result.text.includes('session-10'))
  assert.ok(!result.text.includes('session-11'))
  assert.ok(result.text.includes('ещё +1'))

  engine.sessionStatsOverview = () => Array.from({ length: 10 }, (_, i) => ({
    id: `session-${i + 1}`, compactions: 1, shadowedTokens: 10,
  }))
  result = await executeKompressiya(identityCtx(), invocation('состояние'), engine, '1.2.3')
  assert.ok(!result.text.includes('ещё +'))
})

test('/compress справка и английские синонимы', async () => {
  for (const verb of ['справка', 'помощь', 'help', '--help', '-h']) {
    const help = await executeKompressiya(identityCtx(), invocation(verb), mockEngine(), '1.2.3')
    assert.equal(help.kind, 'success', `${verb} показывает справку`)
    assert.ok(help.text.includes('/compress'))
    assert.ok(help.text.includes('/compress состояние'))
    assert.ok(help.text.includes('/compress настроить'))
    assert.ok(help.text.includes('без вызова ИИ'))
  }
  const unknown = await executeKompressiya(identityCtx(), invocation('чепуха'), mockEngine(), '1.2.3')
  assert.equal(unknown.kind, 'error')
  assert.ok(unknown.text.includes('Неизвестная подкоманда'))
})

test('/compress настроить меняет логические, числовые значения и оценку токенов', async () => {
  const engine = mockEngine()
  let result = await executeKompressiya(identityCtx(), invocation('настроить dedup выкл'), engine, 'v')
  assert.equal(result.kind, 'success')
  assert.equal(engine.dcp.dedup, false)
  result = await executeKompressiya(identityCtx(), invocation('set dedup true'), engine, 'v')
  assert.equal(engine.dcp.dedup, true)

  result = await executeKompressiya(identityCtx(), invocation('настроить maxItems 5'), engine, 'v')
  assert.equal(engine.dcp.maxItems, 5)
  result = await executeKompressiya(identityCtx(), invocation('настроить tokenEstimate ascii'), engine, 'v')
  assert.equal(engine.dcp.tokenEstimate, 'ascii')
  result = await executeKompressiya(identityCtx(), invocation('настроить tokenEstimate плотная'), engine, 'v')
  assert.equal(engine.dcp.tokenEstimate, 'cjk')
  result = await executeKompressiya(identityCtx(), invocation('настроить thresholdRatio 0,7'), engine, 'v')
  assert.equal(engine.config.thresholdRatio, 0.7)
  result = await executeKompressiya(identityCtx(), invocation('настроить roundInterval 0'), engine, 'v')
  assert.equal(engine.dcp.roundInterval, 0)
  assert.ok(result.text.includes('отключено'))
  result = await executeKompressiya(identityCtx(), invocation('настроить notice вкл'), engine, 'v')
  assert.equal(engine.dcp.notice, true)
  result = await executeKompressiya(identityCtx(), invocation('настроить onModelSwitch авто'), engine, 'v')
  assert.equal(engine.dcp.onModelSwitch, 'auto')
  result = await executeKompressiya(identityCtx(), invocation('настроить modelSwitchMinTokens 0'), engine, 'v')
  assert.equal(engine.dcp.modelSwitchMinTokens, 0)
  result = await executeKompressiya(identityCtx(), invocation('настроить language ru'), engine, 'v')
  assert.equal(engine.dcp.language, 'ru')
})

test('/compress настроить отвергает плохие ключи и значения и защищает retainRatio', async () => {
  const engine = mockEngine()
  let result = await executeKompressiya(identityCtx(), invocation('настроить nope 1'), engine, 'v')
  assert.equal(result.kind, 'error')
  assert.ok(result.text.includes('неизвестный ключ'))

  result = await executeKompressiya(identityCtx(), invocation('настроить maxItems ноль'), engine, 'v')
  assert.equal(result.kind, 'error')
  result = await executeKompressiya(identityCtx(), invocation('настроить thresholdRatio 0.1'), engine, 'v')
  assert.equal(result.kind, 'error')
  assert.ok(result.text.includes('retainRatio'))
  assert.equal(engine.config.thresholdRatio, 0.8)
  result = await executeKompressiya(identityCtx(), invocation('настроить language en'), engine, 'v')
  assert.equal(result.kind, 'error')
  assert.ok(result.text.includes('только русский'))
  result = await executeKompressiya(identityCtx(), invocation('настроить onModelSwitch иногда'), engine, 'v')
  assert.equal(result.kind, 'error')
  result = await executeKompressiya(identityCtx(), invocation('настроить'), engine, 'v')
  assert.equal(result.kind, 'error')
})

test('/compress настроить печатает подсказку о сохранении в cordis.patch.yml', async () => {
  const result = await executeKompressiya(identityCtx(), invocation('настроить dedup off'), mockEngine(), 'v')
  assert.equal(result.kind, 'success')
  assert.ok(result.text.includes('cordis.patch.yml'))
  assert.ok(result.text.includes('dedup = off'))
  assert.ok(result.text.includes('пяти штатных пресетов'))
  assert.ok(result.text.includes('config'))
  assert.ok(result.text.includes('пассивный host-экземпляр'))
})

test('пассивный host-экземпляр явно показан в состоянии и предупреждает о настройке', async () => {
  const passive = mockEngine()
  passive.config = Object.freeze({ thresholdRatio: 0.7, retainRatio: 0.16, auto: false })
  passive.dcp.roundInterval = 0
  passive.dcp.onModelSwitch = 'off'
  const status = await executeKompressiya(identityCtx(), invocation('состояние'), passive, 'v')
  assert.ok(status.text.includes('Режим: пассивный (auto=false'))
  assert.ok(status.text.includes('auto=false'))
  assert.ok(status.text.includes('ручная /compress работает'))
  const set = await executeKompressiya(identityCtx(), invocation('настроить roundInterval 50'), passive, 'v')
  assert.ok(set.text.includes('Внимание: это пассивный host-экземпляр'))
})

test('/compress корректно разворачивает busy-обёртку rc.4 и различает причины', async () => {
  const ok = { shadowedSeqs: [1, 2, 3], shadowedTokenCount: 999, summarySeq: 42 }
  const withResult = await executeKompressiya({ compaction: { compactNow: async () => ok } }, invocation('compact'), mockEngine(), 'v')
  assert.equal(withResult.kind, 'success')
  assert.equal(withResult.sourceEventSeq, 42)

  const wrapped = new ManualCompactionError('busy', 'manual compaction requires an idle agent', {
    cause: new ManualCompactionError('summary', 'manual compaction could not produce a smaller summary'),
  })
  const summaryFail = await executeKompressiya(
    { compaction: { compactNow: async () => { throw wrapped } } },
    invocation('compact'), mockEngine(), 'v',
  )
  assert.equal(summaryFail.kind, 'error')
  assert.ok(summaryFail.text.includes('Не удалось получить пригодную сводку'))
  assert.ok(!summaryFail.text.includes('не простаивает'))

  const busy = await executeKompressiya(
    { compaction: { compactNow: async () => { throw new ManualCompactionError('busy', 'real busy') } } },
    invocation('compact'), mockEngine(), 'v',
  )
  assert.equal(busy.kind, 'error')
  assert.ok(busy.text.includes('не простаивает'))

  const cancelledInner = await executeKompressiya(
    { compaction: { compactNow: async () => { throw new ManualCompactionError('busy', 'wrapped', { cause: new ManualCompactionError('cancelled', 'c') }) } } },
    invocation('compact'), mockEngine(), 'v',
  )
  assert.ok(cancelledInner.text.includes('отменено'))

  const cancelled = await executeKompressiya(
    { compaction: { compactNow: async () => { throw new Error('aborted') } } },
    invocation('compact', { signal: AbortSignal.abort() }), mockEngine(), 'v',
  )
  assert.ok(cancelled.text.includes('отменено'))
})
