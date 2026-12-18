import { test } from 'node:test'
import assert from 'node:assert/strict'

let loaded
globalThis.window = {
  __ModuleLoader__: {
    load(definition) { loaded = definition },
  },
}
await import('../client.js')

function fakeReact() {
  return {
    createElement(tag, props, ...children) {
      return { tag, props, children }
    },
  }
}

function setup(responder) {
  const plugin = loaded.factory((name) => {
    assert.equal(name, 'react')
    return fakeReact()
  })
  const contributions = []
  const remoteCalls = []
  const toasts = []
  const icons = []
  const disposers = []
  let dictionaries = {}
  let dict = {}
  const ctx = {
    effect(factory, _label) {
      const dispose = factory()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    },
    locale: {
      register(ns, registered) { dictionaries = registered; dict = registered.ru; return () => {} },
      bind() { return (key) => dict[key] ?? key },
    },
    slots: {
      register(definition, component) { return { definition, component } },
      inject(name, factory) {
        assert.equal(name, 'contextMenu.icon')
        const iterator = factory()
        for (let step = iterator.next(); !step.done; step = iterator.next()) icons.push(step.value)
        return () => {}
      },
    },
    contextMenus: {
      register(definition) { contributions.push(definition); return () => {} },
      notify(text, success) { toasts.push({ text, success }) },
    },
    remote: {
      commands: {
        async execute(sessionId, line, attachments) {
          remoteCalls.push({ sessionId, line, attachments })
          return responder(sessionId, line)
        },
      },
    },
  }
  plugin.apply(ctx)
  return { plugin, contributions, remoteCalls, toasts, icons, ctx, dictionaries }
}

test('клиентский модуль загружается под именем пакета и объявляет нужные сервисы', () => {
  assert.equal(loaded.id, 'dsh-kompressiya-chata')
  const plugin = loaded.factory(() => fakeReact())
  for (const service of ['slots', 'locale', 'contextMenus', 'remote', 'remote.commands']) {
    assert.ok(plugin.inject.includes(service), `нет сервиса ${service}`)
  }
  const { dictionaries } = setup(() => ({ ok: true, value: undefined }))
  assert.deepEqual(Object.keys(dictionaries).sort(), ['de', 'en', 'es', 'fr', 'ja', 'pt', 'ru', 'zh'])
  for (const dictionary of Object.values(dictionaries)) {
    assert.equal(dictionary['menu.compress'], 'Сжать чат')
    assert.equal(dictionary['menu.status'], 'Состояние компрессии')
  }
})

test('пункты меню зарегистрированы и в «Других действиях», и в контекстном меню сеанса', () => {
  const { contributions, icons } = setup(() => ({ ok: true, value: undefined }))
  assert.deepEqual(contributions.map((c) => c.target).sort(), ['session', 'sessionHeader'])
  for (const contribution of contributions) {
    const actions = contribution.resolve(
      contribution.target === 'sessionHeader'
        ? { sessionId: 's1' }
        : { sessionId: 's1', displayTitle: 'Мой чат' },
      new AbortController().signal,
    )
    assert.deepEqual(actions.map((a) => a.label), ['Сжать чат', 'Состояние компрессии', 'Справка по компрессии'])
    assert.deepEqual(actions.map((a) => a.id), ['compress', 'status', 'help'])
    assert.ok(actions.every((a) => typeof a.run === 'function'))
    assert.equal(actions[0].separatorBefore, true, 'один разделитель перед блоком команд')
    assert.equal(actions[1].separatorBefore, undefined)
    assert.equal(actions[2].separatorBefore, undefined, 'справка не отрывается от двух других команд')
  }
  assert.equal(icons.length, 3)
  assert.deepEqual(icons.map((i) => i.definition.key).sort(), [
    'kompressiya-chata.compress', 'kompressiya-chata.help', 'kompressiya-chata.status',
  ])
  for (const icon of icons) {
    const node = icon.component({})
    assert.equal(node.tag, 'svg')
    assert.equal(node.props.viewBox, '0 0 20 20')
  }
})

test('пункты меню вызывают русские подкоманды /compress', async () => {
  const { contributions, remoteCalls, toasts } = setup((_id, line) => ({
    ok: true,
    value: {
      commandId: 'cmd-1',
      result: { kind: 'success', text: `выполнено: ${line}`, ...(line === '/compress' ? { sourceEventSeq: 42 } : {}) },
    },
  }))
  const header = contributions.find((c) => c.target === 'sessionHeader')
  const [compact, status, help] = header.resolve({ sessionId: 's1' }, new AbortController().signal)
  await compact.run()
  await status.run()
  await help.run()
  assert.deepEqual(remoteCalls.map((c) => c.line), ['/compress', '/compress состояние', '/compress справка'])
  assert.ok(remoteCalls.every((c) => c.sessionId === 's1' && c.attachments.length === 0))
  assert.equal(toasts.length, 1)
  assert.equal(toasts[0].success, true)
  assert.ok(toasts[0].text.includes('Сжатие чата завершено'))

  const sessionMenu = contributions.find((c) => c.target === 'session')
  const [sessionCompact] = sessionMenu.resolve({ sessionId: 's2', displayTitle: 'Другой чат' }, new AbortController().signal)
  await sessionCompact.run()
  assert.equal(remoteCalls.at(-1).sessionId, 's2')
  assert.ok(toasts.at(-1).text.includes('Другой чат'))
  assert.ok(toasts.at(-1).text.includes('Сжатие чата «Другой чат» завершено'))
})

test('тост сжатия не врёт при отсутствии истории; действия чужого сеанса называют адрес результата', async () => {
  const { contributions, toasts } = setup((_id, line) => ({
    ok: true,
    value: {
      commandId: 'c',
      result: {
        kind: 'success',
        text: line === '/compress'
          ? 'Подходящей для сжатия истории пока нет: разговор слишком короткий или нет безопасного участка.'
          : 'выполнено',
      },
    },
  }))
  const header = contributions.find((c) => c.target === 'sessionHeader')
  const [headerCompact, headerStatus, headerHelp] = header.resolve({ sessionId: 's1' }, new AbortController().signal)
  await headerCompact.run()
  assert.equal(toasts.length, 0, 'если сжатия не было, зелёного тоста «завершено» нет')
  await headerStatus.run()
  await headerHelp.run()
  assert.equal(toasts.length, 0, 'в текущем чате результат уже виден строкой команды')

  const sessionMenu = contributions.find((c) => c.target === 'session')
  const [foreignCompact, foreignStatus, foreignHelp] = sessionMenu.resolve(
    { sessionId: 's2', displayTitle: 'Другой чат' },
    new AbortController().signal,
  )
  await foreignStatus.run()
  assert.equal(toasts.at(-1).success, true)
  assert.ok(toasts.at(-1).text.includes('Другой чат'))
  assert.ok(toasts.at(-1).text.includes('Результат'))
  await foreignHelp.run()
  assert.ok(toasts.at(-1).text.includes('Другой чат'))
  await foreignCompact.run()
  assert.equal(toasts.at(-1).success, true)
  assert.ok(toasts.at(-1).text.includes('Другой чат'))
  assert.ok(toasts.at(-1).text.includes('подходящей для сжатия истории нет'))
})

test('неизвестная команда, ошибка команды и сбой транспорта показывают русские уведомления', async () => {
  let scenario = 'notFound'
  const { contributions, toasts } = setup(() => {
    if (scenario === 'notFound') return { ok: true, value: undefined }
    if (scenario === 'cmdError') return { ok: true, value: { commandId: 'c', result: { kind: 'error', text: 'Не удалось получить пригодную сводку.' } } }
    if (scenario === 'remoteError') return { ok: false, error: { message: 'Нет соединения', code: 'gateway/offline' } }
    throw new Error('Связь потеряна')
  })
  const header = contributions.find((c) => c.target === 'sessionHeader')
  const actions = header.resolve({ sessionId: 's1' }, new AbortController().signal)

  await actions[1].run()
  assert.equal(toasts.at(-1).success, false)
  assert.ok(toasts.at(-1).text.includes('недоступна на сервере'))

  scenario = 'cmdError'
  await actions[2].run()
  assert.equal(toasts.at(-1).success, false)
  assert.ok(toasts.at(-1).text.includes('завершилась с ошибкой'))
  assert.ok(toasts.at(-1).text.includes('Не удалось получить пригодную сводку'))

  scenario = 'remoteError'
  await actions[1].run()
  assert.equal(toasts.at(-1).success, false)
  assert.ok(toasts.at(-1).text.includes('Нет соединения'))
  assert.ok(toasts.at(-1).text.includes('gateway/offline'))

  scenario = 'throw'
  await actions[2].run()
  assert.equal(toasts.at(-1).success, false)
  assert.ok(toasts.at(-1).text.includes('Связь потеряна'))
})
