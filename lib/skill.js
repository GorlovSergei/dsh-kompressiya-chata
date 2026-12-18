/**
 * Встроенная справка по настройке «Компрессии чата».
 *
 * `skills/kompressiya-chata-config/SKILL.md` подаётся через
 * `ctx.skills.registerProvider`: агент, которого просят настроить сжатие,
 * выполнить `/compress` или разобраться в триггерах, получает руководство
 * автоматически, а не угадывает имена ключей и формат конфигурации.
 *
 * @module dsh-kompressiya-chata/skill
 */

import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

// Не импортируем @deepseek-ai/dsh-skill во время выполнения: в изолированной
// раскладке pnpm его транзитивные хостовые зависимости могут быть недоступны.
// Хост сам передаёт реальный сервис; этому модулю нужен лишь обычный объект-
// провайдер. Значение ранга зеркалит встроенный ранг dsh-skill.
const BUNDLED_SKILL_RANK = 600

/** Имя провайдера и самого навыка. */
export const SKILL_PROVIDER_NAME = 'kompressiya-chata-config'

/** Тело навыка; путь `../skills/` ведёт от `lib/` к корню пакета. */
const SKILL_BODY_URL = new URL('../skills/kompressiya-chata-config/SKILL.md', import.meta.url)

/** Каталог ресурсов навыка, чтобы относительные ссылки из него разрешались. */
const SKILL_RESOURCE_BASE = {
  kind: 'directory',
  path: fileURLToPath(new URL('../skills/kompressiya-chata-config/', import.meta.url)),
}

const SKILL_INVOCATION = { modelInvocable: true, userInvocable: true }

/**
 * Описание для маршрутизации навыка.
 * Должно дословно совпадать с frontmatter SKILL.md (это проверяет тест).
 */
export const SKILL_DESCRIPTION = 'Плагин «Компрессия чата» (dsh-kompressiya-chata): детерминированное сжатие контекста без вызова ИИ. Читать перед настройкой /compress, разбором сжатия или параметров thresholdRatio, roundInterval, onModelSwitch: грамматика команды, 12 ключей /compress настроить, сохранение в cordis.patch.yml, пять триггеров, субагенты. Триггеры: компрессия чата, сжатие контекста, /compress, compaction, thresholdRatio, roundInterval.'

const SKILL_CANDIDATE = {
  name: SKILL_PROVIDER_NAME,
  description: SKILL_DESCRIPTION,
  invocation: SKILL_INVOCATION,
  provider: SKILL_PROVIDER_NAME,
  source: 'bundled',
  resourceBase: SKILL_RESOURCE_BASE,
  rank: BUNDLED_SKILL_RANK,
  locator: SKILL_BODY_URL,
}

/** Запись каталога встроенного навыка, отдаваемая реестром навыков хоста. */
export const skillProvider = {
  name: SKILL_PROVIDER_NAME,
  list(_options) {
    return Promise.resolve([SKILL_CANDIDATE])
  },
  async get(_candidate, _options) {
    return {
      name: SKILL_CANDIDATE.name,
      description: SKILL_CANDIDATE.description,
      invocation: SKILL_CANDIDATE.invocation,
      provider: SKILL_CANDIDATE.provider,
      source: SKILL_CANDIDATE.source,
      resourceBase: SKILL_RESOURCE_BASE,
      content: stripFrontmatter(await readFile(SKILL_BODY_URL, 'utf8')),
    }
  },
}

/**
 * Снять ведущий YAML-frontmatter (`---` / тело / `---`).
 * `SkillDefinition.content` должен быть инструкцией уже без метаданных —
 * так же, как его отдаёт файловый провайдер навыков. Функция устойчива к
 * входу без frontmatter или с незакрытым блоком: такой текст возвращается
 * без изменений.
 */
export function stripFrontmatter(raw) {
  const firstLineEnd = raw.indexOf('\n')
  if (firstLineEnd < 0 || raw.slice(0, firstLineEnd).replace(/\r$/, '') !== '---') return raw
  let lineStart = firstLineEnd + 1
  while (lineStart <= raw.length) {
    const nextNewline = raw.indexOf('\n', lineStart)
    const lineEnd = nextNewline < 0 ? raw.length : nextNewline
    if (raw.slice(lineStart, lineEnd).replace(/\r$/, '') === '---') {
      return raw.slice(nextNewline < 0 ? raw.length : nextNewline + 1).trim()
    }
    if (nextNewline < 0) return raw
    lineStart = nextNewline + 1
  }
  return raw
}
