/**
 * Классификация ожидаемых ошибок ручного сжатия.
 *
 * В DSH 0.3.0-rc.4 `BasicCompactionEngine.compactNow()` заворачивает любую
 * ошибку `agent.runMaintenance` в `ManualCompactionError('busy')`. Поэтому
 * исходный код (`summary`, `commit`, `cancelled`, …) может лежать в цепочке
 * `cause`. Без разворачивания команда показывала бы «агент не простаивает»
 * на ошибку сводки, а триггеры интервала/смены модели бесконечно повторяли
 * бы попытку на каждой границе простоя.
 */

import { ManualCompactionError } from '@deepseek-ai/dsh-compaction'

/**
 * Достать наиболее конкретный код `ManualCompactionError` из ошибки или её
 * цепочки `cause`.
 *
 * @param {unknown} error - пойманная ошибка.
 * @returns {'busy'|'cancelled'|'changed'|'summary'|'commit'|'persistence'|undefined}
 */
export function manualCompactionCode(error) {
  let current = error
  const seen = new Set()
  let sawBusy = false
  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current)
    const candidate = /** @type {{code?: unknown, name?: unknown, cause?: unknown}} */ (current)
    const isManual = current instanceof ManualCompactionError || candidate.name === 'ManualCompactionError'
    if (isManual) {
      if (typeof candidate.code === 'string' && candidate.code.length > 0) {
        if (candidate.code !== 'busy') return candidate.code
        sawBusy = true
      }
    }
    current = candidate.cause
  }
  return sawBusy ? 'busy' : undefined
}

/**
 * Есть ли смысл повторить попытку на следующей границе простоя:
 * только настоящая занятость агента или отмена.
 */
export function isRetryableCompactionError(error) {
  const code = manualCompactionCode(error)
  return code === 'busy' || code === 'cancelled'
}
