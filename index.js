/**
 * Плагин DeepSeek Harness: локальная компрессия чата.
 * Регистрирует слэш-команды в меню чата (по образцу dsh-dcp).
 * Работает полностью локально, без внешних API.
 */

export const name = 'компрессия-чата'

export const inject = ['commands']

function compressText(text, level = 'максимальный') {
  if (!text || typeof text !== 'string') return ''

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
      /\b(ну|вот|типа|короче|как бы|в общем|в принципе|так сказать|собственно говоря|кстати|к слову|между прочим|вообще|на самом деле)\b/gi,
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
    .filter(s => s.trim().length > 8)
    .join(' ')
    .replace(/\s{2,}/g, ' ')
    .trim()

  return result
}

export function apply(ctx) {
  if (!ctx.commands) {
    console.warn('[компрессия-чата] Сервис commands недоступен')
    return
  }

  ctx.commands.register({
    name: 'compress',
    description: 'Локальная компрессия выделенного или введённого текста (максимальный уровень)',
    input: { hint: '[текст для сжатия]' },
    handler: ({ rawInput }) => {
      const text = (rawInput || '').trim()
      if (!text) {
        return {
          kind: 'error',
          text: 'Укажите текст после команды: /compress ваш текст'
        }
      }
      const compressed = compressText(text, 'максимальный')
      return {
        kind: 'success',
        text: compressed || 'После компрессии текст стал пустым.'
      }
    }
  })

  ctx.commands.register({
    name: 'compress-soft',
    description: 'Мягкая локальная компрессия текста',
    input: { hint: '[текст]' },
    handler: ({ rawInput }) => {
      const text = (rawInput || '').trim()
      if (!text) {
        return { kind: 'error', text: 'Укажите текст: /compress-soft ваш текст' }
      }
      const compressed = compressText(text, 'мягкий')
      return {
        kind: 'success',
        text: compressed || 'После компрессии текст стал пустым.'
      }
    }
  })

  ctx.commands.register({
    name: 'compress-help',
    description: 'Справка по командам компрессии',
    handler: () => ({
      kind: 'success',
      text: [
        'Команды плагина «Компрессия чата»:',
        '',
        '/compress [текст]       — максимальная компрессия',
        '/compress-soft [текст]  — мягкая компрессия',
        '/compress-help          — эта справка',
        '',
        'Работает полностью локально, без внешних запросов.',
        'Удаляет повторы и вводные слова, сохраняя основной смысл.'
      ].join('\n')
    })
  })

  console.log('[компрессия-чата] Команды /compress, /compress-soft, /compress-help зарегистрированы.')
}
