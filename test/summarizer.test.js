import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  clip,
  parseCheckpointSections,
  extractFacts,
  composeSummary,
  summarizeDeterministically,
  estimateTextTokens,
  estimateMessageTokens,
  noticeText,
  modelSwitchNoticeText,
  SECTIONS,
} from '../lib/summarizer.js'

const user = (text) => ({ id: 'u', role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
const checkpoint = (text) => ({
  id: 'c', role: 'user', content: [{ type: 'text', text }],
  source: { kind: 'compact-checkpoint', compactionId: 'sim-1' },
})
const assistant = (blocks) => ({
  id: 'a', role: 'assistant', content: blocks,
  source: { kind: 'model', provider: 'p', model: 'm' },
})
const toolCall = (id, name, args) => ({ type: 'tool-call', id, name, arguments: JSON.stringify(args) })
const toolResult = (callId, lines, isError = false) => ({
  id: 'r', role: 'tool', toolCallId: callId, isError,
  content: lines.map((text) => ({ type: 'text', text })), source: { kind: 'tool', callId },
})
const estimate = (message) => Math.ceil(JSON.stringify(message.content ?? []).length / 4)
const cfg = {
  dedup: true, purgeErrors: true, maxItems: 10, maxItemChars: 200, maxSummaryTokens: 2048,
  language: 'ru', tokenEstimate: 'cjk', protectedTools: ['write', 'edit', 'apply_patch'],
}

function sampleRegion() {
  return [
    user('Исправь ошибку редиректа на странице входа и обнови README.'),
    assistant([
      { type: 'text', text: 'Сначала прочитаю модуль авторизации.\n- [ ] добавить регрессионный тест\n- [x] воспроизвести локально' },
      toolCall('c1', 'fs.read', { file_path: '/app/src/auth/login.ts' }),
    ]),
    toolResult('c1', ['export function login() { … 400 строк … }']),
    assistant([toolCall('c2', 'bash', { command: 'git log --oneline -5' })]),
    toolResult('c2', ['abc123 fix callback\nabc000 init']),
    assistant([toolCall('c3', 'fs.edit', { file_path: '/app/src/auth/login.ts' })]),
    toolResult('c3', ['applied']),
    assistant([
      { type: 'text', text: 'Правка внесена; повторяю тот же поиск для проверки.' },
      toolCall('c4', 'fs.search', { pattern: 'redirect', path: '/app/src' }),
    ]),
    toolResult('c4', ['найдено 3 совпадения']),
    assistant([toolCall('c5', 'fs.search', { pattern: 'redirect', path: '/app/src' })]),
    toolResult('c5', ['найдено 3 совпадения']),
    assistant([toolCall('c6', 'fs.read', { file_path: '/app/missing/deps.lock' })]),
    toolResult('c6', ["ENOENT: no such file or directory, open '/app/missing/deps.lock'"], true),
    assistant([{ type: 'text', text: 'С кодом закончил; далее README.' }]),
  ]
}

test('clip схлопывает пробелы и ограничивает длину', () => {
  assert.equal(clip('a  b\n\t c', 100), 'a b c')
  assert.equal(clip('x'.repeat(50), 10).length, 10)
  assert.ok(clip('x'.repeat(50), 10).endsWith('…'))
})

test('parseCheckpointSections читает русские и старые английские заголовки', () => {
  const ru = parseCheckpointSections(
    'вступление\n\n<compacted-summary>\n## Основной запрос и намерение\n- первое\n- второе\n\n## Текущая работа\n- устарело\n</compacted-summary>',
  )
  assert.deepEqual(ru.get(SECTIONS.intent), ['первое', 'второе'])
  assert.deepEqual(ru.get(SECTIONS.current), ['устарело'])

  const legacy = parseCheckpointSections(
    '## Primary Request and Intent\n- migrate billing\n\n## Files and Code\n- /old/path.ts — R×3\n\n## Critical Context\n- сохранить это\n',
  )
  assert.deepEqual(legacy.get(SECTIONS.intent), ['migrate billing'])
  assert.deepEqual(legacy.get(SECTIONS.files), ['/old/path.ts — R×3'])
  assert.deepEqual(legacy.get(SECTIONS.context), ['сохранить это'])
})

test('extractFacts собирает намерения, файлы, команды, ошибки, задачи и повторы', () => {
  const facts = extractFacts(sampleRegion())
  assert.equal(facts.messageCount, 14)
  assert.equal(facts.intents.length, 1)
  assert.ok(facts.intents[0].includes('редиректа'))
  assert.equal(facts.files.get('/app/src/auth/login.ts').reads, 1)
  assert.equal(facts.files.get('/app/src/auth/login.ts').writes, 1)
  assert.deepEqual(facts.commands, ['git log --oneline -5'])
  assert.equal(facts.errors.length, 1)
  assert.ok(facts.errors[0].includes('ENOENT'))
  assert.deepEqual(facts.pendingTodos, ['добавить регрессионный тест'])
  assert.equal(facts.toolCallCount, 6)
  const dup = [...facts.dupCounts.values()].find((entry) => entry.count > 1)
  assert.equal(dup.count, 2)
  assert.equal(dup.name, 'fs.search')
  assert.ok(facts.lastAssistantText.includes('README'))
})

test('extractFacts переносит прошлую сводку в русские разделы (EN → RU)', () => {
  const prior = checkpoint(
    '<compacted-summary>\n## Primary Request and Intent\n- migrate the billing service\n\n## Next Step\n- stale step\n</compacted-summary>',
  )
  const facts = extractFacts([prior, user('continue')])
  assert.deepEqual(facts.carried.get(SECTIONS.intent), ['migrate the billing service'])
  assert.deepEqual(facts.intents, ['continue'])
})

test('composeSummary выводит все русские разделы в каноническом порядке', () => {
  const facts = extractFacts(sampleRegion())
  const text = composeSummary(facts, cfg)
  const headers = [...text.matchAll(/^## (.+)$/gm)].map((match) => match[1])
  assert.deepEqual(headers, [
    SECTIONS.intent, SECTIONS.concepts, SECTIONS.files, SECTIONS.errors,
    SECTIONS.todos, SECTIONS.current, SECTIONS.next, SECTIONS.context,
  ])
  assert.ok(text.includes('- /app/src/auth/login.ts — записи: 1, чтения: 1'))
  assert.ok(text.includes('fs.search'))
  assert.ok(text.includes('вызовов: 2'))
  assert.ok(text.includes('Следующий шаг') && text.includes('добавить регрессионный тест'))
})

test('composeSummary переносит старые факты, не дублирует русские и отбрасывает устаревшее', () => {
  const prior = checkpoint(
    `<compacted-summary>\n## Primary Request and Intent\n- migrate the billing service\n- Исправь ошибку редиректа на странице входа и обнови README.\n\n## Files and Code\n- /old/path.ts — R×3\n\n## Current Work\n- stale\n</compacted-summary>`,
  )
  const facts = extractFacts([prior, ...sampleRegion()])
  const text = composeSummary(facts, cfg)
  assert.ok(text.includes('migrate the billing service'))
  assert.ok(text.includes('/old/path.ts — R×3'))
  assert.ok(!text.includes('stale'))
  const intentSection = text.split(`## ${SECTIONS.intent}`)[1].split('##')[0]
  assert.equal((intentSection.match(/Исправь ошибку редиректа/g) ?? []).length, 1, 'старый и новый одинаковый запрос не дублируется')
  const currentSection = text.split(`## ${SECTIONS.current}`)[1].split('##')[0]
  assert.ok(currentSection.includes('README'))
})

test('composeSummary сворачивает старые ошибки при purgeErrors', () => {
  const messages = []
  for (let index = 0; index < 15; index += 1) {
    messages.push(assistant([toolCall(`e${index}`, 'bash', { command: `step ${index}` })]))
    messages.push(toolResult(`e${index}`, [`Error ${index}: boom`], true))
  }
  const facts = extractFacts(messages)
  const text = composeSummary(facts, { ...cfg, maxItems: 3 })
  assert.ok(text.includes('Error 14: boom'))
  assert.ok(text.includes('пропущено более ранних ошибок'))
  assert.ok(!text.includes('Error 0: boom'))
})

test('summarizeDeterministically стабилен, без LLM и не зависит от system-head', () => {
  const input = { messages: sampleRegion() }
  const first = summarizeDeterministically(input, cfg, estimate)
  const second = summarizeDeterministically(input, cfg, estimate)
  assert.deepEqual(first, second)
  assert.equal(first.provider, 'dsh-kompressiya-chata')
  assert.equal(first.model, 'deterministic-v1')
  assert.equal(first.summary.length, 1)
  assert.equal(first.summary[0].type, 'text')
  assert.ok(first.summary[0].text.length > 100)

  const hugeSystem = { role: 'system', content: [{ type: 'text', text: 'СИСТЕМНЫЙ ПРОМПТ '.repeat(5000) }], source: { kind: 'system-prompt' } }
  const developer = { role: 'developer', content: [{ type: 'text', text: 'обновление инструментов' }], source: { kind: 'developer' } }
  const withHead = summarizeDeterministically({ messages: [hugeSystem, developer, ...sampleRegion()] }, cfg, estimate)
  assert.equal(withHead.summary[0].text, first.summary[0].text, 'system/developer не влияют на сводку и её бюджет')
})

test('summarizeDeterministically сжимает до короткой формы при тесном бюджете', () => {
  const input = { messages: [...sampleRegion(), ...sampleRegion()] }
  const result = summarizeDeterministically(input, { ...cfg, maxSummaryTokens: 120 }, estimate)
  assert.ok(estimate({ role: 'user', content: result.summary, source: { kind: 'user' } }) <= 120 * 1.35)
  assert.ok(result.summary[0].text.includes('Компрессия чата'))
})

function duplicateRegion(duplicates = ['edit', 'search']) {
  const messages = [user('Воспроизведи повторные вызовы инструментов.')]
  if (duplicates.includes('edit')) {
    messages.push(
      assistant([toolCall('p1', 'fs.edit', { file_path: '/app/src/a.ts' })]),
      toolResult('p1', ['applied']),
      assistant([toolCall('p2', 'fs.edit', { file_path: '/app/src/a.ts' })]),
      toolResult('p2', ['applied']),
    )
  }
  if (duplicates.includes('search')) {
    messages.push(
      assistant([toolCall('p3', 'fs.search', { pattern: 'needle', path: '/app/src' })]),
      toolResult('p3', ['found 1 match']),
      assistant([toolCall('p4', 'fs.search', { pattern: 'needle', path: '/app/src' })]),
      toolResult('p4', ['found 1 match']),
    )
  }
  return messages
}

test('protectedTools защищает инструменты записи, но оставляет пометку о поиске', () => {
  const text = composeSummary(extractFacts(duplicateRegion()), cfg)
  assert.ok(text.includes('вызовов: 2'))
  assert.ok(text.includes('fs.search('))
  assert.ok(!text.includes('fs.edit('))

  const onlySearch = composeSummary(extractFacts(duplicateRegion(['search'])), { ...cfg, protectedTools: ['search'] })
  assert.ok(!onlySearch.includes('вызовов: 2'))
  const noProtection = composeSummary(extractFacts(duplicateRegion(['edit'])), { ...cfg, protectedTools: [] })
  assert.ok(noProtection.includes('fs.edit('))
})

test('оценка токенов учитывает CJK, кириллицу и режим ascii', () => {
  assert.equal(estimateTextTokens('你好世界'), 2)
  assert.equal(estimateTextTokens('abcdefgh'), 2)
  assert.equal(estimateTextTokens('你好 world!'), 3)
  assert.equal(estimateTextTokens('你好世界', 'ascii'), 1)
  assert.equal(estimateTextTokens('abcdefgh', 'ascii'), 2)
  assert.equal(estimateTextTokens('Привет мир', 'ascii'), 3)
  // Кириллица плотнее латиницы: та же длина оценивается дороже, чем в ascii.
  assert.ok(estimateTextTokens('Привет мир') > estimateTextTokens('Привет мир', 'ascii'))
  assert.equal(estimateTextTokens('Привет мир'), 4)
})

test('оценка сообщения учитывает tool-call и role-tool', () => {
  const call = assistant([
    { type: 'text', text: 'Привет' },
    { type: 'tool-call', id: 'c', name: 'bash', arguments: '{"command":"тест"}' },
  ])
  const result = toolResult('c', ['результат'])
  assert.ok(estimateMessageTokens(call) > 0)
  assert.ok(estimateMessageTokens(result) > 0)
})

test('русские ошибки и задачи распознаются, «ошибок нет» не ложная ошибка', () => {
  const messages = [
    user('Проверь сборку'),
    assistant([{ type: 'text', text: 'План:\nЗадача: добавить тест\nTODO: проверить лог' }]),
    assistant([toolCall('c1', 'bash', { command: 'сборка' })]),
    toolResult('c1', ['Ошибка: не удалось открыть build/out.js']),
    assistant([toolCall('c2', 'bash', { command: 'проверка' })]),
    toolResult('c2', ['Ошибок не найдено']),
  ]
  const facts = extractFacts(messages)
  assert.ok(facts.errors.some((line) => line.includes('не удалось открыть')))
  assert.ok(!facts.errors.some((line) => line.includes('Ошибок не найдено')))
  assert.ok(facts.pendingTodos.includes('добавить тест'))
  assert.ok(facts.pendingTodos.includes('проверить лог'))
})

test('внедрённый контекст и skill-invocation не становятся намерениями', () => {
  const messages = [
    user('привет'),
    { id: 's', role: 'user', content: [{ type: 'text', text: 'Current runtime context snapshot' }], source: { kind: 'runtime-context', form: 'snapshot' } },
    { id: 'c', role: 'user', content: [{ type: 'text', text: '<system-reminder> skill catalog body' }], source: { kind: 'skill-catalog', form: 'catalog' } },
    { id: 'i', role: 'user', content: [{ type: 'text', text: '<system-reminder> AGENTS.md instructions body' }], source: { kind: 'agent-instructions', form: 'instructions' } },
    { id: 'k', role: 'user', content: [{ type: 'text', text: 'ОГРОМНЫЕ ИНСТРУКЦИИ НАВЫКА' }], source: { kind: 'skill-invocation', name: 'x', form: 'instructions' } },
    { id: 'p', role: 'user', content: [{ type: 'text', text: '<system-reminder> This session has a fresh persistent PTC environment...' }], source: { kind: 'ptc-mode' } },
    { id: 'r', role: 'user', content: [{ type: 'text', text: '<system-reminder> произвольный внедрённый reminder' }], source: { kind: 'other-injection' } },
    user('исправь тему'),
  ]
  const facts = extractFacts(messages)
  assert.deepEqual(facts.intents, ['привет', 'исправь тему'])
  assert.equal(facts.lastUserText, 'исправь тему')
})

test('уведомление продюсера используется как строка намерения', () => {
  const messages = [
    { id: 'n', role: 'user', content: [{ type: 'text', text: 'длинное тело' }], source: { kind: 'subagent-settled', form: 'notice', summary: 'Субагент завершил работу.' } },
    user('продолжай'),
  ]
  const facts = extractFacts(messages)
  assert.deepEqual(facts.intents, ['Субагент завершил работу.', 'продолжай'])
})

test('свои и старые dsh-dcp уведомления пропускаются', () => {
  const messages = [
    user('почини CI'),
    { id: 'n1', role: 'user', content: [{ type: 'text', text: 'Компрессия: сжато 87 элем.' }], source: { kind: 'dsh-kompressiya-chata', form: 'notice', summary: 'Компрессия: сжато 87 элем.' } },
    { id: 'n2', role: 'user', content: [{ type: 'text', text: 'dcp: compacted 5 items' }], source: { kind: 'dsh-dcp', form: 'notice', summary: 'dcp: compacted 5 items' } },
    { id: 'n3', role: 'user', content: [{ type: 'text', text: 'dcp: compacted 5 items' }], source: { kind: 'plugin:dsh-dcp', form: 'notice', summary: 'dcp: compacted 5 items' } },
  ]
  const facts = extractFacts(messages)
  assert.deepEqual(facts.intents, ['почини CI'])
})

test('глобы/поиск без path не попадают в «Файлы и код»', () => {
  const messages = [
    user('найди файлы'),
    assistant([toolCall('g1', 'glob', { pattern: '**/*.ts' })]),
    toolResult('g1', ['a.ts']),
    assistant([toolCall('g2', 'grep', { pattern: 'needle' })]),
    toolResult('g2', ['a.ts:1: needle']),
    assistant([toolCall('g3', 'grep', { pattern: 'needle', path: '/app/src' })]),
    toolResult('g3', ['a.ts:1: needle']),
  ]
  const facts = extractFacts(messages)
  assert.deepEqual([...facts.files.keys()], ['/app/src'])
})

test('noticeText и modelSwitchNoticeText — русские, короткие и с причиной', () => {
  const notice = noticeText('ru', 87, 23456, 'auto')
  assert.ok(notice.startsWith('Компрессия:'))
  assert.ok(notice.includes('87') && notice.includes('23456') && notice.includes('давление контекста'))
  assert.ok(notice.length <= 120)
  assert.ok(noticeText('ru', 1, 2, 'manual').includes('вручную'))
  assert.ok(noticeText('ru', 1, 2, 'round').includes('по интервалу'))
  assert.ok(noticeText('ru', 1, 2, 'overflow').includes('переполнение'))
  assert.ok(modelSwitchNoticeText('ru', 'notice', 'p/old', 'p/new').includes('/compress'))
  assert.ok(modelSwitchNoticeText('ru', 'auto', 'p/old', 'p/new').includes('автоматически'))
})

test('оценка токенов держит русскую сводку в пределах бюджета', () => {
  const intents = Array.from({ length: 30 }, (_, i) => user(`Задача ${i}: исправить редирект входа и добавить тесты`))
  const filler = toolResult('c', ['lorem ipsum '.repeat(60)])
  const region = [...intents, filler]
  const result = summarizeDeterministically({ messages: region }, { ...cfg, maxItems: 100, protectedTools: [] })
  const text = result.summary[0].text
  assert.ok(text.includes('Задача 29'))
  const regionTokens = region.reduce((sum, m) => sum + estimateMessageTokens(m), 0)
  const budget = Math.min(cfg.maxSummaryTokens, Math.floor(regionTokens * 0.45))
  assert.ok(estimateTextTokens(text) <= budget + 1)
})
