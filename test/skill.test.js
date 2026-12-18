import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { SKILL_DESCRIPTION, SKILL_PROVIDER_NAME, skillProvider, stripFrontmatter } from '../lib/skill.js'

const bodyUrl = new URL('../skills/kompressiya-chata-config/SKILL.md', import.meta.url)

test('описание навыка совпадает с frontmatter SKILL.md', async () => {
  const text = await readFile(bodyUrl, 'utf8')
  assert.ok(text.startsWith('---\n'))
  const end = text.indexOf('\n---\n', 4)
  assert.ok(end > 0)
  const frontmatter = text.slice(4, end)
  const nameLine = frontmatter.split('\n').find((line) => line.startsWith('name:'))
  const descriptionLine = frontmatter.split('\n').find((line) => line.startsWith('description:'))
  assert.equal(nameLine, `name: ${SKILL_PROVIDER_NAME}`)
  assert.equal(JSON.parse(descriptionLine.slice('description:'.length).trim()), SKILL_DESCRIPTION)
})

test('провайдер отдаёт русское руководство без frontmatter', async () => {
  assert.equal(skillProvider.name, SKILL_PROVIDER_NAME)
  const list = await skillProvider.list({})
  assert.equal(list.length, 1)
  assert.equal(list[0].name, SKILL_PROVIDER_NAME)
  assert.equal(list[0].description, SKILL_DESCRIPTION)
  assert.equal(list[0].invocation.modelInvocable, true)
  assert.equal(list[0].invocation.userInvocable, true)
  const loaded = await skillProvider.get(list[0], {})
  assert.equal(loaded.name, SKILL_PROVIDER_NAME)
  assert.ok(loaded.content.startsWith('# «Компрессия чата»'))
  assert.ok(!loaded.content.startsWith('---'))
  assert.ok(loaded.content.includes('/compress состояние'))
  assert.ok(loaded.resourceBase.path.endsWith('kompressiya-chata-config') || loaded.resourceBase.path.endsWith('kompressiya-chata-config/') || loaded.resourceBase.path.endsWith('kompressiya-chata-config\\'))
})

test('stripFrontmatter устойчив к отсутствию и незакрытому блоку', () => {
  assert.equal(stripFrontmatter('обычный текст'), 'обычный текст')
  assert.equal(stripFrontmatter('---\nname: x\n'), '---\nname: x\n')
  assert.equal(stripFrontmatter('---\r\nname: x\r\n---\r\nтело'), 'тело')
})
