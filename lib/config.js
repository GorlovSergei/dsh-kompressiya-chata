/**
 * Настройки плагина «Компрессия чата».
 *
 * DCP-настройки плагина добавляются к политике официального
 * compaction-basic. Все ключи необязательны: разрешённые значения по
 * умолчанию и есть поведение «из коробки».
 *
 * @module dsh-kompressiya-chata/config
 */

/** Собственные ключи плагина поверх compaction-basic. */
export const DCP_CONFIG_KEYS = [
  'dedup',
  'purgeErrors',
  'maxItems',
  'maxItemChars',
  'maxSummaryTokens',
  'language',
  'tokenEstimate',
  'protectedTools',
  'roundInterval',
  'notice',
  'onModelSwitch',
  'modelSwitchMinTokens',
]

/** Ключи политики compaction-basic, передаваемые базовому движку без изменений. */
export const BASIC_CONFIG_KEYS = [
  'thresholdRatio',
  'headroomTokens',
  'retainRatio',
  'retainTokens',
  'summarizationProvider',
  'summarizationModel',
  'maxTokens',
  'compactionRetries',
  'maxOverflowRetries',
  'modelPolicies',
  'auto',
]

/**
 * Защищённые инструменты записи по умолчанию.
 *
 * Один и тот же список используется и в схеме Config, и в резолвере:
 * если объявить поле схемы без default, хост материализует его как [],
 * и защита молча выключится. Явный `protectedTools: []` по-прежнему
 * означает «не защищать ничего».
 */
export const PROTECTED_TOOLS = Object.freeze(['write', 'edit', 'apply_patch'])

/** Уведомления о сжатии по умолчанию выключены: каждая строка расходует контекст. */
export const NOTICE_DEFAULT = false

const DEFAULTS = Object.freeze({
  dedup: true,
  purgeErrors: true,
  maxItems: 10,
  maxItemChars: 200,
  maxSummaryTokens: 2048,
  // Плагин русскоязычный: сводка и служебные сообщения всегда на русском.
  language: 'ru',
  // «cjk» — плотная оценка письменностей (CJK и кириллица); ascii — как у хоста.
  tokenEstimate: 'cjk',
  protectedTools: PROTECTED_TOOLS,
  roundInterval: 50,
  notice: NOTICE_DEFAULT,
  onModelSwitch: 'notice',
  modelSwitchMinTokens: 32768,
})

/**
 * Разделить конфигурацию плагина на настройки базового движка и собственные
 * настройки. Неизвестные ключи отвергаются сразу, чтобы опечатка не
 * пряталась за значением по умолчанию.
 *
 * @param {Record<string, unknown>} config - конфигурация строки плагина.
 * @returns {{ basic: Record<string, unknown>, dcp: Record<string, unknown> }}
 */
export function splitConfig(config = {}) {
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('KompressiyaConfig: конфигурация должна быть объектом')
  }
  const known = new Set([...BASIC_CONFIG_KEYS, ...DCP_CONFIG_KEYS])
  for (const key of Object.keys(config)) {
    if (!known.has(key)) throw new Error(`KompressiyaConfig: неизвестный ключ "${key}"`)
  }
  const basic = /** @type {Record<string, unknown>} */ ({})
  for (const key of BASIC_CONFIG_KEYS) {
    if (config[key] !== undefined) basic[key] = config[key]
  }
  const dcp = /** @type {Record<string, unknown>} */ ({})
  for (const key of DCP_CONFIG_KEYS) {
    if (config[key] !== undefined) dcp[key] = config[key]
  }
  return { basic, dcp }
}

/**
 * Проверить и дополнить значениями по умолчанию собственные настройки.
 *
 * @param {Record<string, unknown>} raw - часть конфигурации для плагина.
 * @returns {Readonly<{dedup: boolean, purgeErrors: boolean, maxItems: number, maxItemChars: number, maxSummaryTokens: number, language: 'ru', tokenEstimate: 'cjk'|'ascii', protectedTools: readonly string[], roundInterval: number, notice: boolean, onModelSwitch: 'off'|'notice'|'auto', modelSwitchMinTokens: number}>}
 */
export function resolveDcpConfig(raw = {}) {
  if (raw.dedup !== undefined && typeof raw.dedup !== 'boolean') {
    throw new Error('KompressiyaConfig: dedup должно быть логическим значением')
  }
  if (raw.purgeErrors !== undefined && typeof raw.purgeErrors !== 'boolean') {
    throw new Error('KompressiyaConfig: purgeErrors должно быть логическим значением')
  }
  if (raw.language !== undefined && raw.language !== 'ru') {
    throw new Error('KompressiyaConfig: language — плагин поддерживает только "ru"')
  }
  if (raw.tokenEstimate !== undefined && raw.tokenEstimate !== 'cjk' && raw.tokenEstimate !== 'ascii') {
    throw new Error('KompressiyaConfig: tokenEstimate должно быть "cjk" или "ascii"')
  }
  for (const key of ['maxItems', 'maxItemChars', 'maxSummaryTokens']) {
    const value = raw[key]
    if (value !== undefined && (typeof value !== 'number' || !Number.isInteger(value) || value < 1)) {
      throw new Error(`KompressiyaConfig: ${key} (${String(value)}) должно быть положительным целым числом`)
    }
  }
  if (raw.protectedTools !== undefined) {
    if (!Array.isArray(raw.protectedTools)
      || raw.protectedTools.some((item) => typeof item !== 'string' || item.length === 0)) {
      throw new Error('KompressiyaConfig: protectedTools должно быть массивом непустых строк')
    }
  }
  if (raw.roundInterval !== undefined) {
    const value = raw.roundInterval
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
      throw new Error('KompressiyaConfig: roundInterval должно быть неотрицательным целым числом (0 отключает триггер)')
    }
  }
  if (raw.notice !== undefined && typeof raw.notice !== 'boolean') {
    throw new Error('KompressiyaConfig: notice должно быть логическим значением')
  }
  if (raw.onModelSwitch !== undefined
    && raw.onModelSwitch !== 'off'
    && raw.onModelSwitch !== 'notice'
    && raw.onModelSwitch !== 'auto') {
    throw new Error('KompressiyaConfig: onModelSwitch должно быть "off", "notice" или "auto"')
  }
  if (raw.modelSwitchMinTokens !== undefined) {
    const value = raw.modelSwitchMinTokens
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
      throw new Error('KompressiyaConfig: modelSwitchMinTokens должно быть неотрицательным целым числом (0 отключает порог)')
    }
  }
  return Object.freeze({ ...DEFAULTS, ...raw })
}

/** Ключи, которые команда `/compress настроить` может менять в текущем сеансе. */
export const RUNTIME_SETTABLE = Object.freeze({
  dedup: 'boolean',
  purgeErrors: 'boolean',
  maxItems: 'positive-integer',
  maxItemChars: 'positive-integer',
  maxSummaryTokens: 'positive-integer',
  language: 'language',
  tokenEstimate: 'token-estimate',
  thresholdRatio: 'ratio',
  roundInterval: 'nonnegative-integer',
  notice: 'boolean',
  onModelSwitch: 'model-switch-mode',
  modelSwitchMinTokens: 'nonnegative-integer',
})
