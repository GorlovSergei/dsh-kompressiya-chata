/**
 * Плагин DeepSeek Harness: локальная компрессия чата.
 * Работает только внутри существующих чатов, без внешних API.
 * Названия на русском языке.
 */

import { defineTool } from '@deepseek-ai/dsh-tools'

export const name = 'компрессия-чата'

export const inject = ['tools']

export function apply(ctx) {
  console.log('[компрессия-чата] Плагин загружен. Доступен локальный инструмент компрессии.')

  if (!ctx.tools) {
    console.warn('[компрессия-чата] Сервис tools недоступен')
    return
  }

  ctx.tools.register(defineTool({
    name: 'максимальная_компрессия',
    description: 'Выполняет локальную компрессию текста чата. Удаляет лишние пробелы, повторяющиеся строки, распространённые вводные слова и фразы-паразиты. Сохраняет смысл и ключевые факты. Работает полностью локально, без внешних запросов.',
    parameters: {
      text: {
        type: 'string',
        required: true,
        description: 'Исходный текст чата или диалога для локальной компрессии'
      },
      уровень: {
        type: 'string',
        description: 'Уровень сжатия: максимальный, средний или мягкий (по умолчанию максимальный)'
      }
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }]
    },
    async execute(args) {
      const text = args.text
      const уровень = args.уровень

      if (!text || typeof text !== 'string') {
        return 'Ошибка: необходимо передать текст'
      }

      const level = уровень || 'максимальный'

      let result = text
        .replace(/\r\n/g, '\n')
        .replace(/[ \t]+/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim()

      const lines = result.split('\n')
      const uniqueLines = []
      let prev = ''
      for (const line of lines) {
        const trimmed = line.trim()
        if (trimmed && trimmed !== prev) {
          uniqueLines.push(line)
          prev = trimmed
        } else if (!trimmed) {
          uniqueLines.push(line)
        }
      }
      result = uniqueLines.join('\n').replace(/\n{3,}/g, '\n\n').trim()

      const fillers = {
        мягкий: [
          /\b(ну|вот|типа|короче|как бы|в общем|в принципе|так сказать|собственно говоря)\b/gi
        ],
        средний: [
          /\b(ну|вот|типа|короче|как бы|в общем|в принципе|так сказать|собственно говоря|кстати|к слову|между прочим)\b/gi,
          /\b(я думаю что|мне кажется что|по моему мнению)\b/gi
        ],
        максимальный: [
          /\b(ну|вот|типа|короче|как бы|в общем|в принципе|так сказать|собственно говоря|кстати|к слову|между прочим|вообще|в принципе|на самом деле)\b/gi,
          /\b(я думаю что|мне кажется что|по моему мнению|хочу сказать что|хотел бы отметить что)\b/gi,
          /\b(и так далее|и тому подобное|и прочее)\b/gi
        ]
      }

      const patterns = fillers[level] || fillers['максимальный']
      for (const re of patterns) {
        result = result.replace(re, '')
      }

      result = result
        .replace(/[ \t]{2,}/g, ' ')
        .replace(/ \n/g, '\n')
        .replace(/\n /g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim()

      result = result
        .split(/(?<=[.!?])\s+/)
        .filter(s => s.trim().length > 10)
        .join(' ')
        .replace(/\s{2,}/g, ' ')
        .trim()

      if (!result) {
        return 'После компрессии текст стал пустым. Исходный текст содержал преимущественно вводные слова и повторы.'
      }

      return result
    }
  }))
}
