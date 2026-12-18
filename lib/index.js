/**
 * «Компрессия чата» — детерминированный движок сжатия контекста для DSH.
 *
 * Заменяет LLM-суммаризацию compaction-basic детерминированным извлечением
 * технической сводки: ноль вспомогательных вызовов языковой модели на одно
 * сжатие, одинаковый результат для одинакового входа. Всё остальное —
 * пороги давления, хранение хвоста, восстановление после переполнения,
 * транзакционная целостность и парность tool-call/tool-result — наследуется
 * от BasicCompactionEngine; переопределён только `summarize()`.
 *
 * Архитектура воспроизводит dsh-dcp 0.15.2 (fan56, Apache-2.0); русская
 * версия добавляет русские заголовки сводки, русские сообщения, учёт
 * кириллицы в оценке токенов и пункты меню в клиентской части плагина.
 *
 * @module dsh-kompressiya-chata
 */

import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import z from '@deepseek-ai/schemastery'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import { boundContextSummary, createUserMessage } from '@deepseek-ai/dsh-llm'
import { splitConfig, resolveDcpConfig, PROTECTED_TOOLS, NOTICE_DEFAULT } from './config.js'
import { summarizeDeterministically, noticeText, modelSwitchNoticeText } from './summarizer.js'
import { registerKompressiyaCommand } from './command.js'
import { isRetryableCompactionError } from './errors.js'
import { skillProvider } from './skill.js'

const require = createRequire(import.meta.url)
const { version: VERSION } = require('../package.json')

/**
 * Состояние движка хранится под символьными ключами, а не в #private-полях.
 * Cordis передаёт сервисы через производные получатели (withProps-прокси и
 * Object.create-тени); приватные поля в них brand-check падают, а поиск по
 * символам доходит до состояния исходного экземпляра.
 */
const kRounds = Symbol('kompressiya-chata.rounds')
const kTriggerLabels = Symbol('kompressiya-chata.triggerLabels')
const kRoundInFlight = Symbol('kompressiya-chata.roundInFlight')
const kSessionStats = Symbol('kompressiya-chata.sessionStats')
const kRoutes = Symbol('kompressiya-chata.routes')
const kSwitchPending = Symbol('kompressiya-chata.switchPending')
const kRegisterAssistantMessageCounter = Symbol('kompressiya-chata.registerAssistantMessageCounter')
const kRegisterRoundTrigger = Symbol('kompressiya-chata.registerRoundTrigger')
const kMaybeRoundCompact = Symbol('kompressiya-chata.maybeRoundCompact')
const kRegisterModelSwitchWatch = Symbol('kompressiya-chata.registerModelSwitchWatch')
const kMaybeOnModelSwitch = Symbol('kompressiya-chata.maybeOnModelSwitch')
const kAttemptSwitchCompaction = Symbol('kompressiya-chata.attemptSwitchCompaction')
const kRecordStats = Symbol('kompressiya-chata.recordStats')
const kRecordSessionStats = Symbol('kompressiya-chata.recordSessionStats')
const kAppendNotice = Symbol('kompressiya-chata.appendNotice')
const kAppendSwitchNotice = Symbol('kompressiya-chata.appendSwitchNotice')
const kMeetsMinTokens = Symbol('kompressiya-chata.meetsMinTokens')

/**
 * Смена модели меньше чем через столько ответов ассистента после последнего
 * сжатия игнорируется: старую историю ещё не успели накопить.
 */
const MODEL_SWITCH_MIN_ROUNDS = 10

/** Схема переопределения политики для конкретной модели — как у compaction-basic. */
const modelPolicy = z.object({
  provider: z.string().required(),
  model: z.string().required(),
  thresholdRatio: z.number(),
  headroomTokens: z.number().step(1).min(0),
  retainRatio: z.number(),
  retainTokens: z.number().step(1).min(0),
  summarizationProvider: z.string(),
  summarizationModel: z.string(),
  maxTokens: z.number().step(1).min(1),
  compactionRetries: z.number().step(1).min(0),
  maxOverflowRetries: z.number().step(1).min(0),
})

/**
 * Детерминированный движок: переопределён `summarize()`, остальное унаследовано.
 * Рядом с унаследованной `/compact` регистрирует `/compress` и отдаёт
 * встроенную справку через реестр навыков.
 */
export class KompressiyaEngine extends BasicCompactionEngine {
  // Массив inject в Cordis заменяет, а не дополняет родительский:
  // перечисляем все унаследованные сервисы плюс собственные.
  static inject = ['llm', 'tokenMeter', 'sessions', 'sessionProjections', 'commands', 'skills']

  static Config = z.object({
    // Ключи политики compaction-basic (передаются ему без изменений)
    thresholdRatio: z.number(),
    headroomTokens: z.number().step(1).min(0),
    retainRatio: z.number(),
    retainTokens: z.number().step(1).min(0),
    summarizationProvider: z.string(),
    summarizationModel: z.string(),
    maxTokens: z.number().step(1).min(1),
    compactionRetries: z.number().step(1).min(0),
    maxOverflowRetries: z.number().step(1).min(0),
    modelPolicies: z.array(modelPolicy),
    auto: z.boolean(),
    // Настройки «Компрессии чата»
    dedup: z.boolean(),
    purgeErrors: z.boolean(),
    maxItems: z.number().step(1).min(1),
    maxItemChars: z.number().step(1).min(1),
    maxSummaryTokens: z.number().step(1).min(1),
    language: z.string(),
    tokenEstimate: z.string(),
    protectedTools: z.array(z.string()).default([...PROTECTED_TOOLS]),
    roundInterval: z.number().step(1).min(0),
    notice: z.boolean().default(NOTICE_DEFAULT),
    onModelSwitch: z.string(),
    modelSwitchMinTokens: z.number().step(1).min(0),
  })

  /** Разрешённые настройки; меняются в текущем сеансе через `/compress настроить`. */
  dcp

  /** Счётчики для `/compress состояние`. */
  /** @type {{compactions: number, shadowedTokens: number, lastAt: number|null}} */
  dcpStats

  /** Абсолютный путь к модулю; используется в подсказках о сохранении настроек. */
  pluginPath

  constructor(ctx, config = {}) {
    const { basic, dcp } = splitConfig(config)
    super(ctx, basic)
    // Присваивание в конструкторе, а не class fields: в Node 26 V8 теряет
    // последующие символьные поля производного класса.
    /** Счётчики ответов ассистента с последнего сжатия, по сеансам. */
    this[kRounds] = new WeakMap()
    /** Сеансы, для которых следующий compactNow — триггер интервала, а не ручной вызов. */
    this[kTriggerLabels] = new WeakMap()
    /** Сеансы с уже идущим сжатием по интервалу. */
    this[kRoundInFlight] = new WeakSet()
    /** Статистика сжатий по живым сеансам (WeakMap не удерживает сеансы). */
    this[kSessionStats] = new WeakMap()
    /** Последний маршрут provider/model по сеансам — для отслеживания смены модели. */
    this[kRoutes] = new WeakMap()
    /** Сеансы с ожидающим автосжатием после смены модели. */
    this[kSwitchPending] = new WeakSet()
    this.dcp = { ...resolveDcpConfig(dcp) }
    this.dcpStats = { compactions: 0, shadowedTokens: 0, lastAt: null }
    this.pluginPath = fileURLToPath(import.meta.url)
    const engine = this
    // Встроенная справка. Мягко: в экзотических хостах без реестра навыков
    // движок всё равно должен запускаться; потеря руководства не фатальна.
    try {
      ctx?.skills?.registerProvider?.(() => skillProvider)
    } catch {
      // не фатально — см. комментарий выше
    }
    ctx.effect(function* () {
      yield registerKompressiyaCommand(ctx, engine, VERSION)
    }, 'жизненный цикл команды /compress')
    // Счётчик ведётся всегда: его читает и триггер интервала, и проверка
    // свежести смены модели. Счёт продолжается и при выключенном триггере,
    // чтобы `/compress настроить roundInterval N` включал его в середине сеанса.
    this[kRegisterAssistantMessageCounter]()
    if (this.config.auto) this[kRegisterRoundTrigger]()
    this[kRegisterModelSwitchWatch]()
  }

  /** Считать каждый собранный ответ ассистента одним завершённым кругом LLM. */
  [kRegisterAssistantMessageCounter]() {
    const { ctx } = this
    ctx.on('session/event', (session, event) => {
      if (event.type !== 'assistant/message') return
      this[kRounds].set(session, (this[kRounds].get(session) ?? 0) + 1)
    })
  }

  /** Триггер по интервалу: сжатие на ближайшей границе простоя агента. */
  [kRegisterRoundTrigger]() {
    const { ctx } = this
    ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'idle') this[kMaybeRoundCompact](agent)
    })
  }

  /**
   * Одна попытка сжатия по интервалу для простаивающего агента. Попытка
   * единственна в своём роде; busy и cancelled сохраняют накопленные круги
   * до следующей границы простоя. Остальные ошибки пишутся в журнал, а
   * страховкой остаётся триггер давления.
   */
  [kMaybeRoundCompact](agent) {
    const interval = this.dcp.roundInterval
    if (!interval) return
    const session = agent?.session
    if (session === undefined || this[kRoundInFlight].has(session)) return
    if ((this[kRounds].get(session) ?? 0) < interval) return
    this[kTriggerLabels].set(session, 'round')
    this[kRoundInFlight].add(session)
    const settle = () => this[kRoundInFlight].delete(session)
    const consume = () => {
      this[kRounds].delete(session)
      settle()
    }
    void this.compactNow(agent, new AbortController().signal).then(consume, (error) => {
      if (isRetryableCompactionError(error)) {
        return settle()
      }
      this.ctx.logger.warn(`Сжатие по интервалу не удалось: ${error instanceof Error ? error.message : String(error)}`)
      consume()
    })
  }

  /**
   * Наблюдение за сменой модели: складывает `request/context` по сеансам;
   * смена provider или model считается переключением. Так покрываются все
   * входы — переключатель модели в интерфейсе, настройки по умолчанию и т. д.
   */
  [kRegisterModelSwitchWatch]() {
    const { ctx } = this
    ctx.on('session/event', (session, event) => {
      if (event.type !== 'request/context') return
      const data = /** @type {{data?: {provider?: unknown, model?: unknown}}} */ (event).data
      if (typeof data?.provider !== 'string' || typeof data?.model !== 'string') return
      const route = { provider: data.provider, model: data.model }
      const previous = this[kRoutes].get(session)
      this[kRoutes].set(session, route)
      // Первый запрос только задаёт базу: без предыдущего маршрута не с чем сравнивать.
      if (previous === undefined) return
      if (previous.provider === route.provider && previous.model === route.model) return
      this[kMaybeOnModelSwitch](session, previous, route)
    })
    ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'idle') this[kAttemptSwitchCompaction](agent)
    })
  }

  /**
   * Обработка одной смены модели. Два ограничителя действуют для всех режимов:
   * свежесть (менее 10 ответов ассистента после последнего сжатия — нечего
   * перекрывать) и размер контекста (`modelSwitchMinTokens`).
   * `off` — тишина, `notice` — совет выполнить `/compress`, `auto` — сжатие
   * на следующей границе простоя; при `auto: false` авто понижается до совета.
   */
  [kMaybeOnModelSwitch](session, previous, route) {
    let mode = this.dcp.onModelSwitch
    if (mode === 'off') return
    if (mode === 'auto' && !this.config.auto) mode = 'notice'
    if ((this[kRounds].get(session) ?? 0) < MODEL_SWITCH_MIN_ROUNDS) return
    if (!this[kMeetsMinTokens](session)) return
    const from = `${previous.provider}/${previous.model}`
    const to = `${route.provider}/${route.model}`
    if (mode === 'notice') {
      this[kAppendSwitchNotice](session, 'notice', from, to)
      return
    }
    this[kSwitchPending].add(session)
    this[kAppendSwitchNotice](session, 'auto', from, to)
  }

  /**
   * Порог размера контекста для смены модели: измеряет `tokenMeter` хоста;
   * 0 отключает порог. При ошибке измерения пропускает (fail-open).
   */
  [kMeetsMinTokens](session) {
    const min = this.dcp.modelSwitchMinTokens
    if (!min) return true
    try {
      const meter = /** @type {{measure?: (s: unknown) => {surfaceTokens?: number} | null}} */ (/** @type {any} */ (this.ctx).tokenMeter)
      const measurement = meter?.measure?.(session)
      if (typeof measurement?.surfaceTokens !== 'number') return true
      return measurement.surfaceTokens >= min
    } catch {
      return true
    }
  }

  /** Выполнить отложенное сжатие после смены модели на границе простоя. */
  [kAttemptSwitchCompaction](agent) {
    const session = agent?.session
    if (session === undefined || !this[kSwitchPending].has(session)) return
    if (this[kRoundInFlight].has(session)) return
    this[kSwitchPending].delete(session)
    this[kTriggerLabels].set(session, 'model-switch')
    this[kRoundInFlight].add(session)
    const settle = () => this[kRoundInFlight].delete(session)
    void this.compactNow(agent, new AbortController().signal).then(settle, (error) => {
      settle()
      if (isRetryableCompactionError(error)) {
        this[kSwitchPending].add(session)
        return
      }
      this.ctx.logger.warn(`Сжатие после смены модели не удалось: ${error instanceof Error ? error.message : String(error)}`)
    })
  }

  /** Строка-уведомление о смене модели; ошибка отображения не ломает сжатие. */
  [kAppendSwitchNotice](session, mode, from, to) {
    const summary = boundContextSummary(modelSwitchNoticeText(this.dcp.language, mode, from, to))
    try {
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: summary }],
        source: { kind: 'dsh-kompressiya-chata', form: 'notice', summary },
      }), { surfaceOp: 'append' })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.ctx.logger.warn(`Не удалось добавить уведомление о смене модели: ${message}`)
    }
  }

  /**
   * Единственная переопределённая точка: детерминированно сжать регион.
   * Без LLM и без окна отмены кроме быстрой синхронной обработки.
   */
  async summarize(input, agent, signal) {
    signal?.throwIfAborted()
    try {
      return summarizeDeterministically(input, this.dcp)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new Error(`Детерминированное сжатие «Компрессия чата» не удалось: ${message}`, { cause: error })
    }
  }

  /**
   * Автоматические триггеры (давление, переполнение): каждое сжатие региона
   * учитывается через compactRegion, а одно уведомление выводится на событие
   * триггера. Родительский цикл повторов может закоммитить несколько регионов
   * до падения ниже порога; статистика считает каждый реальный регион.
   */
  async compactIfNeeded(agent, trigger, signal) {
    const label = trigger === 'context-overflow' ? 'overflow' : 'auto'
    const result = await super.compactIfNeeded(agent, trigger, signal)
    if (result !== null) this[kAppendNotice](agent.session, result, label)
    return result
  }

  /**
   * Ручной вход (`/compress`, `/compact`) и собственные триггеры по простою
   * (интервал, смена модели). Родительский `compactNow` обходит
   * `compactRegion`, поэтому без этого переопределения такие пути не попали
   * бы в статистику и уведомления.
   */
  async compactNow(agent, signal, sourceCommandId) {
    const session = agent.session
    const trigger = this[kTriggerLabels].get(session) ?? 'manual'
    try {
      const result = await super.compactNow(agent, signal, sourceCommandId)
      // null — не нашли полезного участка: сбрасываем счётчик, чтобы ранний
      // интервал не пытался снова на каждой границе простоя. Ручной вызов
      // также перезапускает отсчёт интервала.
      if (result === null) this[kRounds].delete(session)
      else this.recordCompaction(session, result, trigger)
      return result
    } finally {
      this[kTriggerLabels].delete(session)
    }
  }

  /** Статистика и перезапуск счётчика для каждого закоммиченного региона. */
  async compactRegion(start, end, agent, signal) {
    const result = await super.compactRegion(start, end, agent, signal)
    this[kRecordStats](agent.session, result)
    return result
  }

  /** Учесть одно сжатие: счётчики, сброс интервала и ожидания смены модели. */
  [kRecordStats](session, result) {
    this.dcpStats.compactions += 1
    this.dcpStats.shadowedTokens += result.shadowedTokenCount
    this.dcpStats.lastAt = Date.now()
    this[kRounds].delete(session)
    this[kSwitchPending].delete(session)
    this[kRecordSessionStats](session, result.shadowedTokenCount)
  }

  /** Накопить статистику по сеансу (WeakMap требует объектный ключ). */
  [kRecordSessionStats](session, shadowedTokenCount) {
    if (session === undefined || session === null || typeof session !== 'object') return
    const entry = this[kSessionStats].get(session) ?? { compactions: 0, shadowedTokens: 0 }
    entry.compactions += 1
    entry.shadowedTokens += shadowedTokenCount
    this[kSessionStats].set(session, entry)
  }

  /** Добавить строку-уведомление о сжатии (по умолчанию выключено). */
  [kAppendNotice](session, result, trigger) {
    if (!this.dcp.notice) return
    const summary = boundContextSummary(noticeText(this.dcp.language, result.shadowedSeqs.length, result.shadowedTokenCount, trigger))
    try {
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: summary }],
        source: { kind: 'dsh-kompressiya-chata', form: 'notice', summary },
      }), { surfaceOp: 'append' })
    } catch (error) {
      // Сжатие уже закоммичено: сбой отображения не должен выглядеть как сбой сжатия.
      const message = error instanceof Error ? error.message : String(error)
      this.ctx.logger.warn(`Не удалось добавить уведомление о сжатии: ${message}`)
    }
  }

  /**
   * Учесть статистику и добавить уведомление для сжатия через compactNow.
   * Публичное имя — точка входа для тестов, не часть контракта DSH.
   */
  recordCompaction(session, result, trigger) {
    this[kRecordStats](session, result)
    this[kAppendNotice](session, result, trigger)
  }

  /**
   * Обзор сжатий по живым сеансам для `/compress состояние`: WeakMap не
   * перечисляется, поэтому обходим список сеансов хоста. Уничтоженные сеансы
   * (включая одноразовых субагентов) исчезают вместе с записями.
   */
  sessionStatsOverview() {
    const overview = []
    for (const session of this.ctx.sessions?.list?.() ?? []) {
      const entry = this[kSessionStats].get(session)
      if (entry === undefined) continue
      overview.push({
        id: session.header?.id ?? '<unknown>',
        compactions: entry.compactions,
        shadowedTokens: entry.shadowedTokens,
      })
    }
    return overview
  }
}

export default KompressiyaEngine
