/**
 * Клиентская половина «Компрессии чата».
 *
 * Добавляет русские команды в два контекстных меню чата:
 *  - «Другие действия» (кнопка «…» в шапке разговора, target sessionHeader);
 *  - правый клик по названию чата / строке сеанса (target session).
 *
 * Пункты меню вызывают серверную команду `/compress` через
 * `ctx.remote.commands.execute`. Хост сам пишет command/run и command/done,
 * поэтому результат (состояние, справка или итог сжатия) появляется в ленте
 * чата обычной строкой команды.
 *
 * Формат модуля — ленивая фабрика `window.__ModuleLoader__`: только
 * `require('react')` из общей таблицы модулей, без импорта Harness-пакетов.
 */
window.__ModuleLoader__.load({
  id: 'dsh-kompressiya-chata',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const NS = 'kompressiya-chata'

    // Только русский язык: плагин русскоязычный по условию задачи.
    const RU = {
      'menu.compress': 'Сжать чат',
      'menu.status': 'Состояние компрессии',
      'menu.help': 'Справка по компрессии',
      'toast.failed': 'Не удалось выполнить команду /compress',
      'toast.notFound': 'Команда /compress недоступна на сервере. Проверьте, что плагин «Компрессия чата» включён.',
      'toast.error': 'Команда /compress завершилась с ошибкой',
      'toast.compactDone': 'Сжатие чата завершено. Результат — в ленте чата.',
    }

    const ICONS = {
      'kompressiya-chata.compress': [
        ['path', { d: 'M4 5h12M6 10h8M4 15h12' }],
        ['path', { d: 'm8 2 2 2 2-2M8 18l2-2 2 2' }],
      ],
      'kompressiya-chata.status': [
        ['path', { d: 'M2.5 10.5h2.7l2.1-5.2 3.3 9.4 2.1-4.2h4.8' }],
      ],
      'kompressiya-chata.help': [
        ['circle', { cx: 10, cy: 10, r: 7.2 }],
        ['path', { d: 'M7.8 7.6a2.3 2.3 0 1 1 3.7 1.7c-.8.6-1.5 1.1-1.5 2.1' }],
        ['path', { d: 'M10 13.7v.1' }],
      ],
    }

    /** Построить React-компонент контурной иконки из списка узлов SVG. */
    function makeIcon(nodes) {
      return function Icon() {
        return h(
          'svg',
          {
            viewBox: '0 0 20 20',
            width: 16,
            height: 16,
            fill: 'none',
            stroke: 'currentColor',
            strokeWidth: 1.65,
            strokeLinecap: 'round',
            strokeLinejoin: 'round',
            'aria-hidden': true,
            focusable: false,
          },
          nodes.map(([tag, props], index) => h(tag, { key: index, ...props })),
        )
      }
    }

    return {
      inject: ['slots', 'locale', 'contextMenus', 'remote', 'remote.commands'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { ru: RU }), 'Компрессия чата: словарь')
        const t = ctx.locale.bind(NS)

        ctx.slots.inject('contextMenu.icon', function* () {
          for (const [key, nodes] of Object.entries(ICONS)) {
            yield ctx.slots.register({ name: 'contextMenu.icon', key }, makeIcon(nodes))
          }
        })

        /** Показать всплывающую ошибку, если команду не удалось даже запустить. */
        const notifyError = (text) => {
          ctx.contextMenus.notify(text, false)
        }

        /**
         * Выполнить серверную команду для указанного сеанса.
         * Возвращает true, если команда принята сервером (успех или её
         * собственная ошибка уже показана в ленте командой command/done).
         */
        const runCommand = async (sessionId, line, options = {}) => {
          let response
          try {
            response = await ctx.remote.commands.execute(sessionId, line, [])
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            notifyError(`${t('toast.failed')}: ${message}`)
            return false
          }
          if (!response.ok) {
            const details = response.error?.message ?? ''
            const code = response.error?.code ?? ''
            notifyError(`${t('toast.failed')}${details ? `: ${details}` : ''}${code ? ` (${code})` : ''}`)
            return false
          }
          if (response.value === undefined) {
            notifyError(t('toast.notFound'))
            return false
          }
          const outcome = response.value.result
          if (outcome?.kind === 'error') {
            // Ошибка команды отображается и в ленте (command/done), и кратким
            // уведомлением — на случай меню чужого/закрытого сеанса.
            notifyError(`${t('toast.error')}: ${outcome.text ?? ''}`.trim())
            return false
          }
          if (options.confirm) ctx.contextMenus.notify(t('toast.compactDone'), true)
          return true
        }

        /** Три русские команды для меню одного сеанса. */
        const actions = (sessionId) => [
          {
            id: 'compress',
            label: t('menu.compress'),
            icon: { key: 'kompressiya-chata.compress' },
            separatorBefore: true,
            failureLabel: t('toast.failed'),
            run: () => runCommand(sessionId, '/compress', { confirm: true }),
          },
          {
            id: 'status',
            label: t('menu.status'),
            icon: { key: 'kompressiya-chata.status' },
            failureLabel: t('toast.failed'),
            run: () => runCommand(sessionId, '/compress состояние'),
          },
          {
            id: 'help',
            label: t('menu.help'),
            icon: { key: 'kompressiya-chata.help' },
            separatorBefore: true,
            failureLabel: t('toast.failed'),
            run: () => runCommand(sessionId, '/compress справка'),
          },
        ]

        // Кнопка «…» в шапке разговора — основная точка входа «в контекстном меню чата».
        ctx.effect(() => ctx.contextMenus.register({
          id: 'kompressiya-chata.header',
          target: 'sessionHeader',
          order: 300,
          observe: () => [ctx.locale],
          resolve: ({ sessionId }) => actions(sessionId),
        }), 'Компрессия чата: меню шапки чата')

        // Правый клик по названию разговора и по строке сеанса в списке.
        ctx.effect(() => ctx.contextMenus.register({
          id: 'kompressiya-chata.session',
          target: 'session',
          order: 500,
          observe: () => [ctx.locale],
          resolve: ({ sessionId }) => actions(sessionId),
        }), 'Компрессия чата: контекстное меню сеанса')
      },
    }
  },
})
