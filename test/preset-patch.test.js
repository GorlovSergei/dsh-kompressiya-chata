import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const patchUrl = new URL('../cordis.patch.yml', import.meta.url)

test('патч отключает host compaction-basic и монтирует пассивный host-экземпляр', async () => {
  const patch = await readFile(patchUrl, 'utf8')
  assert.ok(patch.includes("- id: compaction-basic\n  name: '@deepseek-ai/dsh-compaction-basic'\n  disabled: true"))
  assert.ok(patch.includes('    - id: kompressiya-chata\n      name: dsh-kompressiya-chata\n      config:\n        auto: false\n        roundInterval: 0\n        onModelSwitch: off\n        thresholdRatio: 0.7\n        language: ru'))
})

test('патч заменяет движок сжатия во всех пяти штатных пресетах rc.4', async () => {
  const patch = await readFile(patchUrl, 'utf8')
  for (const id of ['standard', 'chat', 'ptc', 'minimal', 'cordis']) {
    assert.ok(patch.includes(`- id: preset-${id}\n  name: '@deepseek-ai/dsh-agent-preset'`), `нет override preset-${id}`)
  }
  // В декларациях пресетов не должно остаться штатного compaction-basic:
  // единственное упоминание пакета — host-строка отключения выше.
  const nativeRefs = patch.match(/@deepseek-ai\/dsh-compaction-basic/g) ?? []
  assert.equal(nativeRefs.length, 1)
  assert.equal((patch.match(/^          - id: kompressiya-chata$/gm) ?? []).length, 5)
  assert.equal((patch.match(/^            name: dsh-kompressiya-chata$/gm) ?? []).length, 5)
  assert.equal((patch.match(/^              thresholdRatio: 0\.7$/gm) ?? []).length, 5)
  assert.equal((patch.match(/^              language: ru$/gm) ?? []).length, 5)
  assert.ok((patch.match(/^          - id: command-compact$/gm) ?? []).length >= 5)
  assert.ok((patch.match(/^          - id: tool-result-pruner$/gm) ?? []).length >= 3)
})
