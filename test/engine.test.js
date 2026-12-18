import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import { KompressiyaEngine, default as defaultExport } from '../lib/index.js'

function mockCtx(sessions = []) {
  const commands = []
  return {
    on: () => () => {},
    effect: (factory) => {
      const iterator = factory()
      const disposers = []
      let step = iterator.next()
      while (!step.done) {
        disposers.push(step.value)
        step = iterator.next()
      }
      return () => disposers.forEach((dispose) => dispose())
    },
    reflect: { provide: () => {} },
    commands: { register: (command) => { commands.push(command); return () => {} } },
    logger: { info: () => {}, warn: () => {} },
    tokenMeter: {
      estimateMessage: (message) => Math.ceil(JSON.stringify(message.content ?? []).length / 4),
      measure: () => ({ surfaceTokens: 0 }),
    },
    skills: { registerProvider() { return () => {} } },
    sessionProjections: { register: () => () => {} },
    sessions: { list: () => sessions },
    __commands: commands,
  }
}

const region = [
  { id: 'u1', role: 'user', content: [{ type: 'text', text: 'Исправь редирект на странице входа' }], source: { kind: 'user' } },
  {
    id: 'a1', role: 'assistant',
    content: [
      { type: 'text', text: 'Открываю файл' },
      { type: 'tool-call', id: 'c1', name: 'fs.read', arguments: '{"file_path":"/app/login.ts"}' },
    ],
    source: { kind: 'model', provider: 'p', model: 'm' },
  },
  { id: 'r1', role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'содержимое файла '.repeat(120) }], source: { kind: 'tool', callId: 'c1' } },
  {
    id: 'a2', role: 'assistant',
    content: [
      { type: 'text', text: 'Проверяю журнал' },
      { type: 'tool-call', id: 'c2', name: 'bash', arguments: '{"command":"git log --oneline -5"}' },
    ],
    source: { kind: 'model', provider: 'p', model: 'm' },
  },
  { id: 'r2', role: 'tool', toolCallId: 'c2', content: [{ type: 'text', text: 'abc123 fix' }], source: { kind: 'tool', callId: 'c2' } },
  { id: 'a3', role: 'assistant', content: [{ type: 'text', text: 'Готово, проверяю тест.' }], source: { kind: 'model', provider: 'p', model: 'm' } },
]

test('движок создаётся, разделяет конфиг и регистрирует /compress', () => {
  const ctx = mockCtx()
  const engine = new KompressiyaEngine(ctx, { thresholdRatio: 0.7, dedup: false, language: 'ru' })
  assert.equal(engine.config.thresholdRatio, 0.7)
  assert.equal(engine.dcp.dedup, false)
  assert.equal(engine.dcp.language, 'ru')
  assert.equal(engine.dcp.maxItems, 10)
  assert.deepEqual(ctx.__commands.map((command) => command.name), ['compress'])
  assert.match(engine.pluginPath, /lib[\\/]index\.js$/)
  assert.equal(defaultExport, KompressiyaEngine)
})

test('движок отвергает неизвестный ключ и принимает пассивную host-конфигурацию', () => {
  assert.throws(() => new KompressiyaEngine(mockCtx(), { dedupx: 1 }), /неизвестный ключ/)
  const engine = new KompressiyaEngine(mockCtx(), { auto: false, roundInterval: 0, onModelSwitch: 'off', thresholdRatio: 0.7, language: 'ru' })
  assert.equal(engine.config.auto, false)
  assert.equal(engine.dcp.roundInterval, 0)
  assert.equal(engine.dcp.onModelSwitch, 'off')
})

test('summarize() детерминирован, без LLM, на русском и пропускает system-head', async () => {
  const engine = new KompressiyaEngine(mockCtx(), {})
  const first = await engine.summarize({ messages: region }, { session: {}, options: {} })
  const second = await engine.summarize({ messages: region }, { session: {}, options: {} })
  assert.deepEqual(first, second)
  assert.equal(first.provider, 'dsh-kompressiya-chata')
  assert.equal(first.model, 'deterministic-v1')
  assert.ok(first.summary[0].text.includes('## Основной запрос и намерение'))
  assert.ok(first.summary[0].text.includes('/app/login.ts'))

  const system = { role: 'system', content: [{ type: 'text', text: 'СИСТЕМА '.repeat(2000) }], source: { kind: 'system-prompt' } }
  const withSystem = await engine.summarize({ messages: [system, ...region] }, { session: {}, options: {} })
  assert.equal(withSystem.summary[0].text, first.summary[0].text)
})

test('summarize() уважает отмену до начала работы', async () => {
  const engine = new KompressiyaEngine(mockCtx(), {})
  await assert.rejects(
    engine.summarize({ messages: region }, { session: {}, options: {} }, AbortSignal.abort()),
    (error) => error.name === 'AbortError',
  )
})

test('static Config материализует protectedTools и notice по умолчанию', () => {
  const resolved = KompressiyaEngine.Config({
    dedup: false,
    maxItems: 5,
    thresholdRatio: 0.7,
    tokenEstimate: 'ascii',
    modelPolicies: [{ provider: 'p', model: 'm', retainRatio: 0.1 }],
  })
  assert.equal(resolved.dedup, false)
  assert.equal(resolved.maxItems, 5)
  assert.equal(resolved.thresholdRatio, 0.7)
  assert.equal(resolved.tokenEstimate, 'ascii')
  assert.deepEqual(resolved.protectedTools, ['write', 'edit', 'apply_patch'])
  assert.equal(resolved.notice, false)
  assert.equal(resolved.modelPolicies[0].provider, 'p')
  assert.equal(resolved.modelPolicies[0].retainRatio, 0.1)
})

test('inject движка покрывает все сервисы BasicCompactionEngine и добавляет свои', () => {
  const names = new Set(KompressiyaEngine.inject)
  for (const service of BasicCompactionEngine.inject) assert.ok(names.has(service), `нет сервиса ${service}`)
  assert.ok(names.has('commands') && names.has('skills'))
})

test('recordCompaction ведёт статистику, уведомление и обзор по сеансам', () => {
  const session = {
    header: { id: 's1' },
    appended: [],
    append(type, data, opts) { this.appended.push({ type, data, opts }) },
  }
  const engine = new KompressiyaEngine(mockCtx([session]), { notice: true })
  const result = { shadowedSeqs: [1, 2], shadowedTokenCount: 42, summarySeq: 7 }
  engine.recordCompaction(session, result, 'manual')
  assert.equal(engine.dcpStats.compactions, 1)
  assert.equal(engine.dcpStats.shadowedTokens, 42)
  assert.deepEqual(engine.sessionStatsOverview(), [{ id: 's1', compactions: 1, shadowedTokens: 42 }])
  assert.equal(session.appended.length, 1)
  assert.equal(session.appended[0].type, 'user/message')
  assert.equal(session.appended[0].opts.surfaceOp, 'append')
  assert.equal(session.appended[0].data.source.kind, 'dsh-kompressiya-chata')
  assert.equal(session.appended[0].data.source.form, 'notice')
  assert.ok(session.appended[0].data.source.summary.includes('вручную'))
})

test('уведомление о сжатии по умолчанию не добавляется', () => {
  const session = { header: { id: 's1' }, appended: [], append(...args) { this.appended.push(args) } }
  const engine = new KompressiyaEngine(mockCtx([session]), {})
  engine.recordCompaction(session, { shadowedSeqs: [1], shadowedTokenCount: 5, summarySeq: 2 }, 'auto')
  assert.equal(session.appended.length, 0)
  assert.equal(engine.dcpStats.compactions, 1)
})
