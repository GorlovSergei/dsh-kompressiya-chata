/**
 * Детерминированный суммаризатор региона — ядро «Компрессии чата».
 *
 * В отличие от compaction-basic, который переписывает историю через LLM,
 * этот модуль сжимает те же сообщения чистым кодом: дословные намерения
 * пользователя, затронутые файлы, выполненные команды, однострочные ошибки,
 * незавершённые задачи, повторные вызовы инструментов и устойчивые факты
 * прошлой сводки. Ноль вызовов LLM; одинаковый вход всегда даёт одинаковый
 * результат.
 *
 * Заголовки разделов — русские. При этом читаются и старые англоязычные
 * сводки (dsh-dcp и compaction-basic): они переносятся в новые русские
 * разделы, поэтому переход на эту версию не теряет накопленный контекст.
 *
 * @module dsh-kompressiya-chata/summarizer
 */

import { isCompactCheckpointSource } from '@deepseek-ai/dsh-compaction'

/** Заголовки разделов русской сводки. */
export const SECTIONS = Object.freeze({
  intent: 'Основной запрос и намерение',
  concepts: 'Ключевые технические понятия',
  files: 'Файлы и код',
  errors: 'Ошибки и исправления',
  todos: 'Незавершённые задачи',
  current: 'Текущая работа',
  next: 'Следующий шаг',
  context: 'Критически важный контекст',
})

/** Разделы прошлой сводки, которые стоит переносить (устаревшие пересобираются). */
const CARRIED_SECTIONS = new Set([
  SECTIONS.intent,
  SECTIONS.concepts,
  SECTIONS.files,
  SECTIONS.errors,
  SECTIONS.context,
])

/**
 * Совместимость с прежними англоязычными сводками.
 * compaction-basic и dsh-dcp использовали одинаковый набор заголовков.
 */
const LEGACY_HEADERS = new Map([
  ['Primary Request and Intent', SECTIONS.intent],
  ['Key Technical Concepts', SECTIONS.concepts],
  ['Files and Code', SECTIONS.files],
  ['Errors and Fixes', SECTIONS.errors],
  ['Pending Jobs', SECTIONS.todos],
  ['Current Work', SECTIONS.current],
  ['Next Step', SECTIONS.next],
  ['Critical Context', SECTIONS.context],
])

const SUMMARY_OPEN_TAG = '<compacted-summary>'
const SUMMARY_CLOSE_TAG = '</compacted-summary>'

/**
 * Сообщения, которые действительно принадлежат сжимаемому региону.
 *
 * В DSH 0.3.0-rc.4 `compactRegion` передаёт в `summarize()` не только
 * выбранный регион, но и ведущий системный промпт (`role: 'system'`).
 * Его нельзя считать намерением пользователя или сообщением региона:
 * иначе системный текст попадёт в «Основной запрос», а бюджет сводки
 * раздуется на размер системного промпта. Сообщения developer отвечают
 * за служебные обновления каталога инструментов и тоже не входят в регион.
 */
function isRegionMessage(message) {
  return message?.role === 'user' || message?.role === 'assistant' || message?.role === 'tool'
}

/**
 * Ключи аргументов инструментов, значение которых называет путь.
 *
 * `pattern`/`include` у glob/grep — это шаблон поиска, а не файл; включать
 * их в «Файлы и код» нельзя. Для поиска без `path` остаётся только пометка
 * о повторе вызова (если таковая случится).
 */
const PATH_KEYS = ['file_path', 'absolute_path', 'notebook_path', 'path']
/** Ключи аргументов, значение которых — команда оболочки. */
const COMMAND_KEYS = ['command', 'cmd', 'script']
/** Имена инструментов записи (по подстроке). */
const WRITE_TOOL = /write|edit|patch|delete|remove|mkdir|move|rename|create/i
/** Лексика команд, поднимаемая в «Ключевые технические понятия». */
const COMMAND_CONCEPTS = /\b(git|npm|pnpm|yarn|bun|cargo|go|python|pip|uv|docker|kubectl|helm|make|gradle|maven|curl|terraform)\b/gi
/** Строки-чекбоксы задач в любом тексте. */
const TODO_LINE = /^\s*[-*]\s+\[( |x|X)\]\s*(.+)$/gm
/** Английские маркеры задач — только с двоеточием, чтобы не ловить прозу. */
const MARKER_TODO_EN = /^\s*(?:TODO|FIXME)\s*[:：]\s*(.+)$/gim
/** Русские маркеры задач — только с двоеточием. */
const MARKER_TODO_RU = /^\s*(?:Задача|Задачи|Сделать|Надо|Нужно|Осталось|Незавершено)\s*[:：]\s*(.+)$/gim

/** Первая строка ошибки инструмента — английские сигналы. */
const ERROR_LINE_EN = /(error|failed|failure|fatal|exception|enoent|eacces|eperm|denied|refused|not found|cannot |unable |exit code [1-9])/i
/** Первая строка ошибки инструмента — русские сигналы. */
const ERROR_LINE_RU = /(ошибка|сбой|исключение|фатально|аварийно|не удалось|не удаётся|не найден[ао]?|не существует|отказано|запрещено|недоступно|превышено|таймаут|истекло время)/i
/** Фразы, которые сообщают об отсутствии ошибок, а не об ошибке. */
const NO_ERROR_PHRASE = /(?:ошибок|ошибки|проблем)\s+(?:нет|не найдено|не обнаружено)|(?:0|ноль)\s+ошиб/iu

/** Управляющие символы письменностей, которые токенизаторы считают плотными. */
const CJK_CHAR = /[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef\uac00-\ud7af]/g
/** Кириллица: в реальных токенизаторах она заметно плотнее латиницы. */
const CYRILLIC_CHAR = /[\u0400-\u04ff]/g

/**
 * Оценка числа токенов по тексту.
 *
 * - `cjk` (по умолчанию): CJK — примерно 2 символа на токен, кириллица —
 *   примерно 2,5 символа на токен, остальное — 4 символа на токен. Хост
 *   считает все символы по 4 на токен и недооценивает плотные письменности;
 *   здесь сводка получает бюджет, отражающий реальную стоимость.
 * - `ascii`: плоские 4 символа на токен для всего текста — точно как у хоста.
 *
 * @param {string} text - оцениваемый текст.
 * @param {'cjk'|'ascii'} [mode] - режим оценки.
 * @returns {number} оценка в токенах.
 */
export function estimateTextTokens(text, mode = 'cjk') {
  const source = String(text)
  if (mode === 'ascii') return Math.ceil(source.length / 4)
  const cjk = (source.match(CJK_CHAR) ?? []).length
  const cyrillic = (source.match(CYRILLIC_CHAR) ?? []).length
  return Math.ceil(cjk / 2 + cyrillic / 2.5 + (source.length - cjk - cyrillic) / 4)
}

/**
 * Оценка одного сообщения: текстовые блоки и аргументы вызовов инструментов.
 * Результаты инструментов — полноценные сообщения с ролью `tool`.
 *
 * @param {{ role?: string, content?: Array<Record<string, any>> }} message - сообщение.
 * @param {'cjk'|'ascii'} [mode] - режим оценки.
 * @returns {number} оценка в токенах.
 */
export function estimateMessageTokens(message, mode = 'cjk') {
  const parts = []
  for (const block of message?.content ?? []) {
    if (block.type === 'text') parts.push(block.text)
    else if (block.type === 'tool-call') parts.push(block.arguments)
  }
  return estimateTextTokens(parts.join('\n'), mode)
}

/** Русские строки сводки и уведомлений. */
const RU = Object.freeze({
  none: '(нет)',
  elidedIntents: '(пропущено более ранних сообщений пользователя: {n})',
  elidedErrors: '(пропущено более ранних ошибок: {n})',
  dedupNote: '{tool}({args}) — вызовов: {n}; повторные вызовы, последний результат остаётся в сохранённом хвосте',
  contextNote: 'Детерминированно сжато сообщений: {messages}, вызовов инструментов: {calls} (плагин «Компрессия чата»; ИИ для сводки не вызывался)',
  carried: 'перенесено из прошлой сводки',
  terseHeader: 'Детерминированное сжатие (плагин «Компрессия чата»): сообщений — {messages}, вызовов инструментов — {calls}.',
  notice: 'Компрессия: сжато {items} элем. истории (~{tokens} ток.; {trigger})',
  modelSwitchNotice: 'Компрессия: модель {from} → {to} — сначала /compress, чтобы сжать историю прежней модели.',
  modelSwitchAuto: 'Компрессия: модель {from} → {to} — история прежней модели сжимается автоматически.',
})

/** Человеческие названия причин сжатия для уведомления. */
export const TRIGGER_LABELS = Object.freeze({
  manual: 'вручную',
  auto: 'давление контекста',
  pressure: 'давление контекста',
  overflow: 'переполнение контекста',
  'model-switch': 'смена модели',
  round: 'по интервалу',
})

/** Подпись причины сжатия; неизвестная причина остаётся как есть. */
export function triggerLabel(trigger) {
  return TRIGGER_LABELS[trigger] ?? String(trigger)
}

/** Однострочное уведомление о сжатии для ленты чата. */
export function noticeText(language, items, tokens, trigger = 'auto') {
  return RU.notice
    .replace('{items}', String(items))
    .replace('{tokens}', String(tokens))
    .replace('{trigger}', triggerLabel(trigger))
}

/**
 * Однострочное уведомление о смене модели.
 * @param {'ru'} language - язык плагина (оставлен для совместимости API).
 * @param {'notice'|'auto'} mode - совет или объявление об автосжатии.
 * @param {string} fromModel - прежний маршрут.
 * @param {string} toModel - новый маршрут.
 */
export function modelSwitchNoticeText(language, mode, fromModel, toModel) {
  return (mode === 'auto' ? RU.modelSwitchAuto : RU.modelSwitchNotice)
    .replace('{from}', fromModel)
    .replace('{to}', toModel)
}

/** Схлопнуть пробелы и ограничить длину одной строки многоточием. */
export function clip(text, maxChars) {
  const flat = String(text).replace(/\s+/g, ' ').trim()
  return flat.length <= maxChars ? flat : flat.slice(0, maxChars - 1) + '…'
}

/** Текстовые блоки сообщения, склеенные переводом строки. */
function textOf(message) {
  return (message.content ?? [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\n')
}

/**
 * Внедрённый хостом контекст, который переотправляется каждый ход:
 * каталоги навыков, инструкции AGENTS.md и снимки состояния (`form: snapshot`).
 * Копировать его в сводку — чистые потери: модель получает его заново.
 */
function isInjectedContext(message) {
  const source = message.source
  const kind = source?.kind
  if (kind === 'skill-catalog' || kind === 'agent-instructions' || kind === 'skill-invocation') return true
  // PTC-среда и иные reminders приходят как user-сообщения, но это контекст,
  // переотправляемый каждый ход, а не намерение пользователя.
  if (kind === 'ptc-mode') return true
  if (textOf(message).trimStart().startsWith('<system-reminder>')) return true
  return source?.form === 'snapshot'
}

/** Однострочная суть уведомления продюсера (например, о завершении субагента). */
function noticeSummary(message) {
  const source = message.source
  if (source?.form === 'notice' && typeof source.summary === 'string' && source.summary.length > 0) {
    return source.summary
  }
  return undefined
}

/**
 * Строки уведомлений самого плагина (включая старые dsh-dcp) не являются
 * намерениями пользователя: их содержание уже есть в сводке.
 */
const OWN_NOTICE_KINDS = new Set([
  'dsh-kompressiya-chata',
  'kompressiya-chata',
  'plugin:dsh-kompressiya-chata',
  'plugin:kompressiya-chata',
  'dsh-dcp',
  'plugin:dsh-dcp',
])

/** Первая непустая строка текстового результата инструмента. */
function resultFirstLine(message) {
  for (const block of message.content ?? []) {
    if (block.type !== 'text') continue
    const line = block.text
      .split('\n')
      .map((part) => part.trim())
      .find((part) => part.length > 0)
    if (line !== undefined) return { isError: message.isError === true, line }
  }
  return undefined
}

/** Канонический русский заголовок раздела (учитывает старые английские). */
function canonicalHeader(header) {
  const trimmed = String(header).trim()
  return LEGACY_HEADERS.get(trimmed) ?? trimmed
}

/**
 * Разобрать прошлую сводку на разделы `## `.
 * @returns {Map<string, string[]>} канонический заголовок → строки (маркеры сняты).
 */
export function parseCheckpointSections(text) {
  const inner = text.includes(SUMMARY_OPEN_TAG)
    ? text.slice(text.indexOf(SUMMARY_OPEN_TAG) + SUMMARY_OPEN_TAG.length, text.lastIndexOf(SUMMARY_CLOSE_TAG))
    : text
  const sections = new Map()
  let header = ''
  for (const line of inner.split('\n')) {
    const match = /^##\s+(.+?)\s*$/.exec(line)
    if (match !== null) {
      header = canonicalHeader(match[1])
      if (!sections.has(header)) sections.set(header, [])
      continue
    }
    if (header !== '' && line.trim().length > 0) {
      sections.get(header).push(line.trim().replace(/^[-*]\s+/, ''))
    }
  }
  return sections
}

/** Путь из аргументов вызова инструмента. */
function argPath(parsed) {
  if (parsed === undefined || parsed === null) return undefined
  for (const key of PATH_KEYS) {
    const value = parsed[key]
    if (typeof value === 'string' && value.length > 0) return value
  }
  return undefined
}

/** Команда оболочки из аргументов вызова инструмента. */
function argCommand(parsed) {
  if (parsed === undefined || parsed === null) return undefined
  for (const key of COMMAND_KEYS) {
    const value = parsed[key]
    if (typeof value === 'string' && value.length > 0) return value
  }
  return undefined
}

/** Короткое отображение аргументов для пометки о повторах. */
function argDisplay(name, parsed) {
  const path = argPath(parsed)
  if (path !== undefined) return clip(path, 80)
  const command = argCommand(parsed)
  if (command !== undefined) return clip(command, 80)
  if (parsed !== undefined && parsed !== null && typeof parsed === 'object') {
    const first = Object.values(parsed).find((value) => typeof value === 'string' && value.length > 0)
    if (first !== undefined) return clip(first, 80)
  }
  return ''
}

/** Первая строка результата инструмента похожа на ошибку? */
function looksLikeError(line, explicitError) {
  if (explicitError) return true
  if (NO_ERROR_PHRASE.test(line)) return false
  return ERROR_LINE_EN.test(line) || ERROR_LINE_RU.test(line)
}

/**
 * Пройти регион и собрать все детерминированные факты.
 *
 * @param {Array<Record<string, any>>} messages - сообщения региона в порядке поверхности.
 * @returns {object} набор извлечённых фактов.
 */
export function extractFacts(messages) {
  const regionMessages = messages.filter(isRegionMessage)
  const facts = /** @type {{messageCount: number, intents: string[], files: Map<string, {reads: number, writes: number}>, commands: string[], errors: string[], pendingTodos: string[], concepts: Set<string>, dupCounts: Map<string, {name: string, parsed: any, count: number}>, toolCallCount: number, lastUserText: string, lastAssistantText: string, carried: Map<string, string[]>}} */ ({
    messageCount: regionMessages.length,
    intents: [],
    files: new Map(),
    commands: [],
    errors: [],
    pendingTodos: [],
    concepts: new Set(),
    dupCounts: new Map(),
    toolCallCount: 0,
    lastUserText: '',
    lastAssistantText: '',
    carried: new Map(),
  })
  const callsById = new Map()

  const rememberTodoLines = (text) => {
    TODO_LINE.lastIndex = 0
    for (const match of text.matchAll(TODO_LINE)) {
      const item = match[2].trim()
      if (item.length === 0) continue
      if (match[1] === ' ') {
        if (!facts.pendingTodos.some((existing) => existing === item)) facts.pendingTodos.push(item)
      } else {
        const index = facts.pendingTodos.indexOf(item)
        if (index !== -1) facts.pendingTodos.splice(index, 1)
      }
    }
    for (const pattern of [MARKER_TODO_EN, MARKER_TODO_RU]) {
      pattern.lastIndex = 0
      for (const match of text.matchAll(pattern)) {
        const item = match[1].trim()
        if (item.length > 0 && !facts.pendingTodos.some((existing) => existing === item)) facts.pendingTodos.push(item)
      }
    }
  }

  for (const message of regionMessages) {
    if (message.role === 'assistant') {
      const text = textOf(message)
      if (text.trim().length > 0) {
        facts.lastAssistantText = text
        rememberTodoLines(text)
      }
      for (const block of message.content ?? []) {
        if (block.type !== 'tool-call') continue
        facts.toolCallCount += 1
        let parsed
        try {
          parsed = JSON.parse(block.arguments)
        } catch {
          parsed = undefined
        }
        const info = { name: block.name, parsed }
        callsById.set(block.id, info)

        const path = argPath(parsed)
        if (path !== undefined) {
          const entry = facts.files.get(path) ?? { reads: 0, writes: 0 }
          if (WRITE_TOOL.test(block.name)) entry.writes += 1
          else entry.reads += 1
          facts.files.set(path, entry)
          const extension = /\.([a-z0-9]{1,5})$/i.exec(path)
          if (extension !== null) facts.concepts.add(extension[1].toLowerCase())
        }
        const command = argCommand(parsed)
        if (command !== undefined) {
          facts.commands.push(command)
          for (const match of command.match(COMMAND_CONCEPTS) ?? []) facts.concepts.add(match.toLowerCase())
        }
        const key = `${block.name}\u0000${block.arguments}`
        const dup = facts.dupCounts.get(key) ?? { name: block.name, parsed, count: 0 }
        dup.count += 1
        facts.dupCounts.set(key, dup)
      }
      continue
    }

    // Результаты инструментов — отдельные сообщения с ролью tool.
    if (message.role === 'tool') {
      const result = resultFirstLine(message)
      if (result === undefined) continue
      if (!looksLikeError(result.line, result.isError)) continue
      const call = callsById.get(message.toolCallId ?? message.source?.callId)
      const who = call === undefined ? 'tool' : call.name
      facts.errors.push(`${who}: ${result.line}`)
      continue
    }

    // Сообщения роли user: прошлая сводка, настоящий текст пользователя, служебные строки.
    const text = textOf(message)
    if (text.trim().length === 0) continue
    if (isCompactCheckpointSource(message.source)) {
      facts.carried = parseCheckpointSections(text)
      continue
    }
    if (OWN_NOTICE_KINDS.has(message.source?.kind)) continue
    if (isInjectedContext(message)) continue
    const intentText = noticeSummary(message) ?? text
    facts.lastUserText = intentText
    facts.intents.push(intentText)
    rememberTodoLines(intentText)
  }

  for (const command of facts.commands) facts.concepts.add(command.split(/\s+/)[0]?.toLowerCase() ?? '')
  return facts
}

/** Ключ для сравнения строк сводки без учёта регистра, пунктуации и пробелов. */
function dedupeKey(line) {
  return String(line).toLowerCase().replace(/[^\p{L}\p{N}/]/gu, '')
}

/** Объединить перенесённые строки сводки со свежими без повторов. */
function mergeCarried(facts, maxItems) {
  const carriedOf = (header) => facts.carried.get(header) ?? []
  const dedupe = (lines) => {
    const seen = new Set()
    const merged = []
    for (const line of lines) {
      const key = dedupeKey(line)
      if (key.length === 0 || seen.has(key)) continue
      seen.add(key)
      merged.push(line)
    }
    return merged
  }
  const withElision = (lines, elidedTemplate, t) => {
    if (lines.length <= maxItems) return lines
    const kept = lines.slice(-Math.max(1, maxItems - 1))
    kept.unshift(t(elidedTemplate).replace('{n}', String(lines.length - kept.length)))
    return kept
  }
  const mergeFileLines = (fresh, carried) => {
    const freshPaths = new Set(fresh.map((line) => line.split(/\s+—\s+/)[0]?.trim() ?? line))
    const survivors = carried.filter((line) => {
      const path = line.split(/\s+—\s+/)[0]?.trim() ?? line
      return !freshPaths.has(path)
    })
    return [...fresh, ...survivors]
  }
  return { carriedOf, dedupe, withElision, mergeFileLines }
}

/** Отрисовать раздел с пунктами или локальное «(нет)»; null — раздел опущен. */
function renderSection(header, items, t, dropEmpty) {
  const unique = [...new Set(items.filter((item) => item !== undefined && item !== null && String(item).trim().length > 0))]
  if (dropEmpty && unique.length === 0) return null
  const body = unique.length === 0 ? [t('none')] : unique.map((item) => `- ${item}`)
  return [`## ${header}`, ...body, '']
}

/** Компактное описание операций с файлом. */
function describeFileOps(ops) {
  const parts = []
  if (ops.writes > 0) parts.push(`записи: ${ops.writes}`)
  if (ops.reads > 0) parts.push(`чтения: ${ops.reads}`)
  return parts.join(', ')
}

/**
 * Составить детерминированную сводку.
 *
 * @param {object} facts - результат {@link extractFacts}.
 * @param {object} options - разрешённые настройки плюс параметры деградации.
 * @returns {string} markdown-сводка.
 */
export function composeSummary(facts, options) {
  const {
    maxItems, maxItemChars, dedup, purgeErrors,
    protectedTools = [], sectionCap = maxItems, itemChars = maxItemChars, dropEmpty = false,
  } = options
  const t = (key) => RU[key]
  const { carriedOf, dedupe, withElision, mergeFileLines } = mergeCarried(facts, sectionCap)

  const intents = dedupe([
    ...carriedOf(SECTIONS.intent),
    ...facts.intents.map((text) => clip(text, itemChars)),
  ])
  const intentItems = withElision(intents, 'elidedIntents', t)

  const conceptItems = dedupe([...carriedOf(SECTIONS.concepts), ...facts.concepts])

  const freshFileItems = [...facts.files.entries()].map(([path, ops]) =>
    clip(`${path} — ${describeFileOps(ops)}`, itemChars),
  )
  const fileItems = dedupe(mergeFileLines(freshFileItems, carriedOf(SECTIONS.files))).slice(0, sectionCap)

  // purgeErrors сворачивает старые ошибки в примечание, оставляя самые свежие.
  const errorItems = dedupe([
    ...carriedOf(SECTIONS.errors),
    ...facts.errors.map((line) => clip(line, itemChars)),
  ])
  const errorLines = (purgeErrors ? withElision(errorItems, 'elidedErrors', t) : errorItems).slice(0, sectionCap)

  const todoItems = facts.pendingTodos.map((item) => clip(item, itemChars)).slice(0, sectionCap)

  const currentItems = []
  if (facts.lastUserText.trim().length > 0) currentItems.push(clip(facts.lastUserText, itemChars))
  if (facts.lastAssistantText.trim().length > 0) {
    currentItems.push(clip(
      facts.lastAssistantText.split('\n').filter((line) => line.trim().length > 0).slice(0, 2).join(' / '),
      itemChars,
    ))
  }

  const nextItem = todoItems.length > 0 ? todoItems[todoItems.length - 1] : t('none')

  const contextItems = [...carriedOf(SECTIONS.context)]
  if (dedup) {
    for (const dup of facts.dupCounts.values()) {
      if (dup.count < 2) continue
      const isProtected = protectedTools.some((p) => dup.name.includes(p))
      if (isProtected) continue
      const args = argDisplay(dup.name, dup.parsed)
      contextItems.push(t('dedupNote').replace('{tool}', dup.name).replace('{args}', args).replace('{n}', String(dup.count)))
    }
  }
  contextItems.push(t('contextNote').replace('{messages}', String(facts.messageCount)).replace('{calls}', String(facts.toolCallCount)))

  const blocks = [
    renderSection(SECTIONS.intent, intentItems, t, dropEmpty),
    renderSection(SECTIONS.concepts, conceptItems, t, dropEmpty),
    renderSection(SECTIONS.files, fileItems, t, dropEmpty),
    renderSection(SECTIONS.errors, errorLines, t, dropEmpty),
    renderSection(SECTIONS.todos, todoItems, t, dropEmpty),
    renderSection(SECTIONS.current, currentItems, t, dropEmpty),
    renderSection(SECTIONS.next, [nextItem], t, dropEmpty),
    renderSection(SECTIONS.context, contextItems, t, dropEmpty),
  ]
  return blocks
    .filter((section) => section !== null)
    .map((section) => section.join('\n'))
    .join('\n')
    .trim()
}

/** Краткая сводка фиксированной формы для тяжёлого дефицита бюджета. */
function composeTerse(facts, t, itemChars) {
  const files = [...facts.files.keys()].slice(0, 12).join(', ')
  const lastError = facts.errors.length > 0 ? clip(facts.errors[facts.errors.length - 1], Math.min(itemChars, 120)) : t('none')
  const next = facts.pendingTodos.length > 0 ? clip(facts.pendingTodos[facts.pendingTodos.length - 1], Math.min(itemChars, 120)) : t('none')
  const carriedIntents = (facts.carried.get(SECTIONS.intent) ?? []).slice(0, 3).map((line) => clip(line, Math.min(itemChars, 100)))
  const lines = [
    t('terseHeader').replace('{messages}', String(facts.messageCount)).replace('{calls}', String(facts.toolCallCount)),
    `Запрос: ${clip(facts.lastUserText || carriedIntents[0] || t('none'), 160)}`,
    files.length > 0 ? `Файлы: ${files}` : `Файлы: ${t('none')}`,
    `Ошибки: ${lastError}`,
    `Далее: ${next}`,
    ...carriedIntents.map((line) => `Ранее: ${line}`),
  ]
  return lines.join('\n').trim()
}

/**
 * Детерминированно сжать один регион в пределах бюджета токенов.
 *
 * @param {{ messages: Array<Record<string, any>> }} input - воспроизведённый регион.
 * @param {object} dcp - разрешённые настройки.
 * @param {(message: any) => number} [estimateMessageLike] - оценщик токенов сообщения.
 * @returns {{ summary: { type: 'text', text: string }[], provider: string, model: string }}
 */
export function summarizeDeterministically(input, dcp, estimateMessageLike = (message) => estimateMessageTokens(message, dcp.tokenEstimate)) {
  const facts = extractFacts(input.messages)
  // Бюджет считается только по самому региону, без ведущего system-промпта.
  const regionTokens = input.messages.filter(isRegionMessage).reduce((total, message) => total + estimateMessageLike(message), 0)
  const targetTokens = Math.min(dcp.maxSummaryTokens, Math.floor(regionTokens * 0.45))
  const estimate = (text) => estimateMessageLike({ role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })

  const attempts = [
    () => composeSummary(facts, dcp),
    () => composeSummary(facts, { ...dcp, sectionCap: 3, itemChars: 80, dropEmpty: true }),
    () => composeSummary(facts, { ...dcp, sectionCap: 2, itemChars: 60, dropEmpty: true }),
    () => composeTerse(facts, (key) => RU[key], dcp.maxItemChars),
  ]

  let text = attempts[0]()
  for (const attempt of attempts.slice(1)) {
    if (estimate(text) <= targetTokens) break
    text = attempt()
  }
  if (estimate(text) > targetTokens) {
    text = text.slice(0, Math.max(40, targetTokens * 3)).trim()
  }

  return {
    summary: [{ type: 'text', text }],
    provider: 'dsh-kompressiya-chata',
    model: 'deterministic-v1',
  }
}
