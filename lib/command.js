/**
 * Команда `/compress`: ручное сжатие по умолчанию, состояние, справка и
 * настройки текущего сеанса — одна точка входа без обязательных аргументов.
 *
 * Грамматика повторяет dsh-dcp: голый вызов сжимает, чтение и настройка —
 * явные подкоманды. Для русскоязычного интерфейса поддержаны русские
 * синонимы (`сжать`, `состояние`, `справка`, `настроить`); технические
 * латинские имена оставлены для совместимости с образцом.
 *
 * @module dsh-kompressiya-chata/command
 */

import { RUNTIME_SETTABLE } from './config.js'
import { manualCompactionCode } from './errors.js'

const USAGE = `Синтаксис:
  /compress                            сжать чат сейчас (детерминированно, без вызова ИИ)
  /compress сжать | compact            то же самое
  /compress состояние | status         состояние: настройки, сжатия, сэкономленные вызовы ИИ
  /compress справка | help             эта справка (также --help, -h)
  /compress настроить <ключ> <значение>
  /compress set <ключ> <значение>      изменить настройку движка до перезапуска DSH

Ключи для настройки:
  dedup, purgeErrors, maxItems, maxItemChars, maxSummaryTokens,
  language, tokenEstimate, thresholdRatio, roundInterval, notice,
  onModelSwitch, modelSwitchMinTokens

Настройка меняет работающий экземпляр движка. В новом чате это движок
пресета — его настройки общие для всех чатов этого пресета до перезапуска
или перекомпоновки DSH. В старом (открытом до установки) чате это
пассивный host-экземпляр: ручная /compress работает, автоматические
триггеры — нет; для автоматики начните новый чат.

Примеры:
  /compress                              сжать историю сейчас
  /compress состояние                    показать настройки и статистику
  /compress настроить notice on          включить строку-уведомление
  /compress настроить maxItems 16        увеличить число пунктов сводки
  /compress настроить roundInterval 0    отключить сжатие по интервалу

Плагин «Компрессия чата» работает полностью локально: сводку строит код,
а не языковая модель.`

const FAILURE_TEXT = Object.freeze({
  busy: 'Сжатие сейчас недоступно: уже идёт другое сжатие или агент не простаивает.',
  cancelled: 'Сжатие отменено.',
  changed: 'История, выбранная для сжатия, изменилась до замены. Разговор не изменён.',
  summary: 'Не удалось получить пригодную сводку: история слишком мала для сжатия или сводка не меньше исходного текста. Разговор не изменён; попробуйте после накопления истории.',
  commit: 'Сжатие завершилось не полностью; проверьте состояние текущего сеанса перед повтором.',
  persistence: 'Сжатие завершено, но сеанс не удалось сохранить.',
})

const COMPACT_VERBS = new Set(['', 'compact', 'сжать', 'сжатие'])
const STATUS_VERBS = new Set(['status', 'состояние', 'статус'])
const HELP_VERBS = new Set(['help', 'справка', 'помощь', '--help', '-h'])
const SET_VERBS = new Set(['set', 'настроить', 'установить', 'задать'])

const TRUE_VALUES = new Set(['on', 'true', '1', 'да', 'вкл', 'включить', 'включено'])
const FALSE_VALUES = new Set(['off', 'false', '0', 'нет', 'выкл', 'выключить', 'выключено'])

/** Успешный ответ команде; при наличии — привязка к событию сводки. */
function success(text, sourceEventSeq) {
  return sourceEventSeq === undefined ? { kind: 'success', text } : { kind: 'success', text, sourceEventSeq }
}

/** Ошибочный ответ команде. */
function failure(text) {
  return { kind: 'error', text }
}

/** Параметризованное сообщение об ошибке настройки. */
function setError(text) {
  return { ok: false, text }
}

/** Нормализовать введённое пользователем логическое значение. */
function parseBoolean(rawValue) {
  const value = String(rawValue).trim().toLowerCase()
  if (TRUE_VALUES.has(value)) return true
  if (FALSE_VALUES.has(value)) return false
  return undefined
}

/**
 * Применить одну настройку текущего сеанса.
 *
 * @param {object} engine - движок «Компрессии чата».
 * @param {string} rawKey - имя ключа (как в dsh-dcp).
 * @param {string} rawValue - новое значение.
 * @returns {{ok: true, text: string}|{ok: false, text: string}}
 */
function applySet(engine, rawKey, rawValue) {
  const key = String(rawKey)
  const kind = RUNTIME_SETTABLE[key]
  if (kind === undefined) {
    return setError(`неизвестный ключ "${key}". Доступны: ${Object.keys(RUNTIME_SETTABLE).join(', ')}`)
  }
  const raw = String(rawValue).trim()

  if (kind === 'boolean') {
    const parsed = parseBoolean(raw)
    if (parsed === undefined) return setError(`${key}: ожидается on/off, true/false, вкл/выкл или да/нет`)
    engine.dcp[key] = parsed
    return { ok: true, text: `${key} = ${parsed ? 'on' : 'off'} (до перезапуска DSH)` }
  }

  if (kind === 'language') {
    const value = raw.toLowerCase()
    if (!['ru', 'ru-ru', 'рус', 'русский'].includes(value)) {
      return setError('language: плагин «Компрессия чата» поддерживает только русский язык (ru)')
    }
    engine.dcp.language = 'ru'
    return { ok: true, text: 'language = ru (плагин русскоязычный)' }
  }

  if (kind === 'token-estimate') {
    const value = raw.toLowerCase()
    if (['cjk', 'dense', 'плотная', 'плотно'].includes(value)) {
      engine.dcp.tokenEstimate = 'cjk'
      return { ok: true, text: 'tokenEstimate = cjk (плотная оценка: CJK и кириллица)' }
    }
    if (['ascii', 'host', 'хост', 'ascii-хост'].includes(value)) {
      engine.dcp.tokenEstimate = 'ascii'
      return { ok: true, text: 'tokenEstimate = ascii (как у хоста: 4 символа на токен)' }
    }
    return setError('tokenEstimate: ожидается cjk (плотная оценка) или ascii (как у хоста)')
  }

  if (kind === 'model-switch-mode') {
    const value = raw.toLowerCase()
    let mode
    if (['off', 'выкл', 'выключить', 'нет'].includes(value)) mode = 'off'
    else if (['notice', 'уведомлять', 'уведомление', 'напоминать'].includes(value)) mode = 'notice'
    else if (['auto', 'авто', 'автоматически'].includes(value)) mode = 'auto'
    if (mode === undefined) return setError('onModelSwitch: ожидается off (выкл), notice (уведомлять) или auto (авто)')
    engine.dcp.onModelSwitch = mode
    return { ok: true, text: `onModelSwitch = ${mode} (до перезапуска DSH)` }
  }

  const numeric = Number(raw.replace(',', '.'))
  if (!Number.isFinite(numeric)) return setError(`${key}: ожидается число`)

  if (kind === 'ratio') {
    if (numeric <= 0 || numeric > 1) return setError('thresholdRatio: ожидается число в интервале (0, 1]')
    if (engine.config.retainRatio !== undefined && engine.config.retainRatio >= numeric) {
      return setError(`thresholdRatio должен быть больше retainRatio (${engine.config.retainRatio})`)
    }
    engine.config = Object.freeze({ ...engine.config, thresholdRatio: numeric })
    return { ok: true, text: `thresholdRatio = ${numeric} (до перезапуска DSH)` }
  }

  if (kind === 'nonnegative-integer') {
    if (!Number.isInteger(numeric) || numeric < 0) return setError(`${key}: ожидается 0 или положительное целое число`)
    engine.dcp[key] = numeric
    return { ok: true, text: `${key} = ${numeric}${numeric === 0 ? ' (отключено)' : ''} (до перезапуска DSH)` }
  }

  if (!Number.isInteger(numeric) || numeric < 1) return setError(`${key}: ожидается положительное целое число`)
  engine.dcp[key] = numeric
  return { ok: true, text: `${key} = ${numeric} (до перезапуска DSH)` }
}

/**
 * Подсказка, как сохранить настройку после перезапуска в DSH 0.3.0-rc.4.
 *
 * В этой версии автоматические движки живут внутри пяти деклараций
 * пресетов, а не в одной host-строке. Профильная строка с id
 * `kompressiya-chata` переопределяет только пассивный host-экземпляр
 * (ручная команда в старых сеансах), поэтому предлагать её как способ
 * сохранить настройку автоматического сжатия было бы неверно.
 */
function persistenceHint(key, rawValue) {
  return [
    '',
    `Значение ${key} = ${String(rawValue).trim()} действует до перезапуска DSH.`,
    'В DSH 0.3.0-rc.4 постоянные настройки автоматического сжатия находятся в config строк kompressiya-chata внутри деклараций пяти штатных пресетов (standard, chat, ptc, minimal, cordis) в cordis.patch.yml комплекта.',
    'Чтобы сохранить значение для новых чатов, измените config у этих строк (или целиком переопределите декларацию пресета в cordis.patch.yml профиля) и перезапустите DSH.',
    'Профильная строка - id: kompressiya-chata меняет только пассивный host-экземпляр для ручной команды /compress в уже открытых старых сеансах.',
  ].join('\n')
}

/** Человекочитаемый блок состояния движка. */
function statusText(engine, version) {
  const stats = engine.dcpStats
  const dcp = engine.dcp
  const auto = engine.config.auto !== false
  const round = dcp.roundInterval > 0 ? `roundInterval=${dcp.roundInterval}` : 'roundInterval=0 (отключено)'
  const switchPart = dcp.onModelSwitch === 'off'
    ? 'onModelSwitch=off'
    : `onModelSwitch=${dcp.onModelSwitch} minTokens=${dcp.modelSwitchMinTokens}${dcp.modelSwitchMinTokens > 0 ? '' : ' (отключено)'}`
  const lines = [
    `Компрессия чата ${version} — детерминированное сжатие контекста (вызовов ИИ для сводки: 0)`,
    auto
      ? 'Режим: автоматическое сжатие включено (auto=true).'
      : 'Режим: пассивный (auto=false; автоматические триггеры выключены — для них начните новый чат; ручная /compress работает).',
    `Настройки: auto=${auto} dedup=${dcp.dedup} purgeErrors=${dcp.purgeErrors} maxItems=${dcp.maxItems} maxItemChars=${dcp.maxItemChars} maxSummaryTokens=${dcp.maxSummaryTokens} language=${dcp.language} tokenEstimate=${dcp.tokenEstimate} protectedTools=[${dcp.protectedTools.join(', ')}] thresholdRatio=${engine.config.thresholdRatio} ${round} notice=${dcp.notice} ${switchPart}`,
    `Статистика: сжатий: ${stats.compactions}; объём сжатой истории: ~${stats.shadowedTokens} ток.; предотвращено вызовов ИИ: ${stats.compactions}`,
  ]
  const perSession = engine.sessionStatsOverview()
  if (perSession.length > 0) {
    const MAX_SESSIONS = 10
    const shown = perSession.slice(0, MAX_SESSIONS)
    const rest = perSession.length - shown.length
    const items = shown.map(({ id, compactions, shadowedTokens }) => {
      const tokens = shadowedTokens > 0 ? `, ~${shadowedTokens} ток.` : ''
      return `${id} (сжатий: ${compactions}${tokens})`
    })
    if (rest > 0) items.push(`ещё +${rest}`)
    lines.push(`по сеансам: ${items.join(', ')}`)
  }
  if (stats.lastAt !== null) lines.push(`последнее сжатие: ${new Date(stats.lastAt).toLocaleString('ru-RU')}`)
  return lines.join('\n')
}

/** `/compress` (и его синонимы) — ручное детерминированное сжатие. */
async function compactNow(ctx, invocation, engine) {
  try {
    const result = await ctx.compaction.compactNow(invocation.agent, invocation.signal, invocation.commandId)
    if (result === null) return success('Подходящей для сжатия истории пока нет: разговор слишком короткий или нет безопасного участка.')
    return success(
      `Сжато элементов истории: ${result.shadowedSeqs.length} (~${result.shadowedTokenCount} токенов) детерминированно — без вызова ИИ.`,
      result.summarySeq,
    )
  } catch (error) {
    if (invocation.signal.aborted) return failure(FAILURE_TEXT.cancelled)
    const code = manualCompactionCode(error)
    if (code !== undefined) return failure(FAILURE_TEXT[code] ?? error.message)
    throw error
  }
}

/**
 * Выполнить один вызов `/compress`.
 *
 * @param {object} ctx - контекст хоста с сервисом compaction.
 * @param {{rawInput: string, agent: any, signal: AbortSignal, commandId?: string}} invocation - вызов команды.
 * @param {object} engine - движок.
 * @param {string} version - версия плагина.
 * @returns {Promise<{kind: 'success'|'error', text: string, sourceEventSeq?: number}>}
 */
export async function executeKompressiya(ctx, invocation, engine, version) {
  const tokens = String(invocation.rawInput ?? '').trim().split(/\s+/).filter((token) => token.length > 0)
  const [rawSubcommand, ...rest] = tokens
  const subcommand = (rawSubcommand ?? '').toLowerCase()
  if (COMPACT_VERBS.has(subcommand)) return compactNow(ctx, invocation, engine)
  if (STATUS_VERBS.has(subcommand)) return success(statusText(engine, version))
  if (HELP_VERBS.has(subcommand)) return success(USAGE)
  if (SET_VERBS.has(subcommand)) {
    if (rest.length < 2) return failure(USAGE)
    const key = rest[0]
    const rawValue = rest.slice(1).join(' ')
    const outcome = applySet(engine, key, rawValue)
    if (!outcome.ok) return failure(outcome.text)
    const passiveWarning = engine.config.auto === false
      ? '\nВнимание: это пассивный host-экземпляр (auto=false): автоматические триггеры не сработают; для автоматического сжатия начните новый чат.'
      : ''
    return success(`${outcome.text}\n${persistenceHint(key, rawValue)}${passiveWarning}`)
  }
  return failure(`Неизвестная подкоманда "${rawSubcommand}".\n${USAGE}`)
}

/**
 * Зарегистрировать `/compress` в реестре команд хоста.
 * @returns {() => void} disposer для жизненного цикла эффекта Cordis.
 */
export function registerKompressiyaCommand(ctx, engine, version) {
  return ctx.commands.register({
    name: 'compress',
    description: 'Компрессия чата: сжать сейчас без ИИ (аналог «Компактный»); /compress справка — ещё',
    input: { hint: '[сжать|состояние|справка|настроить <ключ> <значение>]' },
    handler: (invocation) => executeKompressiya(ctx, invocation, engine, version),
  })
}

export { USAGE as KOMPRESSIYA_USAGE, FAILURE_TEXT as KOMPRESSIYA_FAILURE_TEXT, applySet as applyKompressiyaSet }
