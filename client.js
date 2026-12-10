/**
 * Client half of the permanent Session deletion: one danger action in the
 * Workspace session menu, a confirmation overlay, and a same-origin call to the
 * Host route that performs the deletion.
 * @module @local/dsh-session-delete/client
 */
window.__ModuleLoader__.load({
  id: 'dsh-session-delete',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const NS = 'sessionDelete'

    const dictionaries = {
      zh: {
        'menu.delete': '删除会话',
        'confirm.title': '永久删除这个会话？',
        'confirm.desc': '“{name}”的会话记录将被永久删除，删除后无法恢复。如果它还有正在运行的工作，会先停止这些工作。',
        'confirm.keep': '取消',
        'confirm.delete': '永久删除',
        'confirm.busy': '正在停止并删除…',
        'toast.deleted': '会话已删除',
        'error.live': '这个会话还有正在运行的工作，没能停下来；请等它结束后再删除。',
        'error.active': '这个会话还有正在运行的工作，没能停下来；请等它结束后再删除。',
        'error.notFound': '这个会话已经不存在了。',
        'error.subagent': '子智能体会话不能单独删除。',
        'error.unmaterialized': '这个会话还没有写入磁盘，暂时无法删除。',
        'error.failed': '删除失败，请稍后重试。',
      },
      en: {
        'menu.delete': 'Delete session',
        'confirm.title': 'Delete this session permanently?',
        'confirm.desc': 'The record of “{name}” will be deleted permanently and cannot be recovered. Work it is still running is stopped first.',
        'confirm.keep': 'Cancel',
        'confirm.delete': 'Delete permanently',
        'confirm.busy': 'Stopping and deleting…',
        'toast.deleted': 'Session deleted',
        'error.live': 'This session still has work running and it could not be stopped. Try again once it is idle.',
        'error.active': 'This session still has work running and it could not be stopped. Try again once it is idle.',
        'error.notFound': 'This session no longer exists.',
        'error.subagent': 'A subagent session cannot be deleted on its own.',
        'error.unmaterialized': 'This session has not been written to disk yet, so it cannot be deleted.',
        'error.failed': 'Deletion failed. Try again shortly.',
      },
    }

    /** One pending confirmation, owned here and rendered by the frame overlay. */
    function createRequestStore() {
      let value = null
      const listeners = new Set()
      return {
        get: () => value,
        set(next) {
          value = next
          for (const listener of [...listeners]) listener()
        },
        subscribe(listener) {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
      }
    }

    function TrashIcon() {
      return h('svg', {
        viewBox: '0 0 24 24', width: 16, height: 16, fill: 'none', 'aria-hidden': true,
        style: { display: 'block', color: 'currentColor' },
      }, h('path', {
        d: 'M4 7h16M10 4h4a1 1 0 0 1 1 1v2H9V5a1 1 0 0 1 1-1ZM6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M10 11v6M14 11v6',
        stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round',
      }))
    }

    const buttonStyle = {
      appearance: 'none',
      border: '1px solid var(--dsw-alias-border-l2)',
      background: 'transparent',
      color: 'var(--dsw-alias-label-primary)',
      borderRadius: 8,
      padding: '6px 14px',
      fontSize: 13,
      lineHeight: '20px',
      cursor: 'pointer',
      fontFamily: 'inherit',
    }

    /**
     * Subscribe one component to the pending confirmation store.
     * @param store - pending confirmation store.
     * @returns the current pending request and its setter.
     */
    function usePending(store) {
      const [pending, setPending] = React.useState(store.get())
      React.useEffect(() => store.subscribe(() => { setPending(store.get()) }), [store])
      return [pending, setPending]
    }

    return {
      inject: ['slots', 'locale', 'contextMenus'],
      apply(ctx) {
        const requests = createRequestStore()
        ctx.effect(() => ctx.locale.register(NS, dictionaries), 'session-delete: locale')
        const t = ctx.locale.bind(NS)
        let disposed = false

        async function callDelete(sessionId) {
          const response = await fetch(new URL('session-delete/delete', document.baseURI), {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId }),
          })
          let payload
          try {
            payload = await response.json()
          } catch {
            payload = undefined
          }
          if (!response.ok || payload?.ok !== true) {
            const code = payload?.error?.code
            const known = {
              live: t('error.live'),
              active: t('error.active'),
              'not-found': t('error.notFound'),
              subagent: t('error.subagent'),
              unmaterialized: t('error.unmaterialized'),
            }[code]
            const error = new Error(known ?? t('error.failed'))
            error.code = code
            throw error
          }
          return payload
        }

        function ConfirmDialog() {
          const [pending, setPending] = usePending(requests)
          const [busy, setBusy] = React.useState(false)
          const [failure, setFailure] = React.useState(null)
          const titleId = 'session-delete-confirm-title'
          React.useEffect(() => {
            if (pending === null) return undefined
            setBusy(false)
            setFailure(null)
            const onKey = (event) => {
              if (event.key !== 'Escape') return
              event.preventDefault()
              requests.set(null)
            }
            window.addEventListener('keydown', onKey, true)
            return () => { window.removeEventListener('keydown', onKey, true) }
          }, [pending])
          if (pending === null) return null
          const close = () => { if (!busy) requests.set(null) }
          const confirm = async () => {
            if (busy) return
            setBusy(true)
            setFailure(null)
            try {
              await callDelete(pending.sessionId)
              if (disposed) return
              requests.set(null)
              ctx.contextMenus.notify(t('toast.deleted'), true)
            } catch (error) {
              if (disposed) return
              setBusy(false)
              setFailure(error instanceof Error ? error.message : t('error.failed'))
            }
          }
          return h('div', {
            role: 'presentation',
            onMouseDown: (event) => { if (event.target === event.currentTarget) close() },
            style: {
              position: 'fixed', inset: 0, zIndex: 3200,
              background: 'rgba(0, 0, 0, 0.34)',
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              padding: 24,
            },
          }, h('div', {
            role: 'alertdialog',
            'aria-modal': true,
            'aria-labelledby': titleId,
            style: {
              width: 'min(420px, 100%)',
              background: 'var(--dsw-alias-bg-overlay)',
              color: 'var(--dsw-alias-label-primary)',
              border: '1px solid var(--dsw-alias-border-l1)',
              borderRadius: 14,
              boxShadow: '0 18px 48px rgba(0, 0, 0, 0.28)',
              padding: '20px 20px 16px',
              fontFamily: 'inherit',
            },
          }, [
            h('div', {
              key: 'title', id: titleId,
              style: { fontSize: 15, fontWeight: 600, lineHeight: '22px', marginBottom: 8 },
            }, t('confirm.title')),
            h('div', {
              key: 'desc',
              style: { fontSize: 13, lineHeight: '20px', color: 'var(--dsw-alias-label-secondary)' },
            }, t('confirm.desc', { name: pending.title })),
            failure === null ? null : h('div', {
              key: 'failure',
              style: {
                marginTop: 12, fontSize: 12, lineHeight: '18px',
                color: 'var(--dsw-alias-state-error-primary)',
              },
            }, failure),
            h('div', {
              key: 'actions',
              style: { display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 20 },
            }, [
              h('button', {
                key: 'keep', type: 'button', onClick: close, disabled: busy,
                style: { ...buttonStyle, opacity: busy ? 0.6 : 1 },
              }, t('confirm.keep')),
              h('button', {
                key: 'delete', type: 'button', onClick: () => { void confirm() }, disabled: busy,
                style: {
                  ...buttonStyle,
                  border: '1px solid var(--dsw-alias-state-error-primary)',
                  background: 'var(--dsw-alias-state-error-primary)',
                  color: '#fff',
                  fontWeight: 600,
                  opacity: busy ? 0.7 : 1,
                },
              }, busy ? t('confirm.busy') : t('confirm.delete')),
            ]),
          ]))
        }

        ctx.effect(() => ctx.slots.inject('contextMenu.icon', function* () {
          yield ctx.slots.register({ name: 'contextMenu.icon', key: `${NS}.trash` }, TrashIcon)
        }), 'session-delete: menu icon')

        ctx.effect(() => ctx.slots.inject('shell.overlay', () => ctx.slots.register(
          { name: 'shell.overlay', id: 'session-delete-confirm' },
          ConfirmDialog,
        )), 'session-delete: confirmation overlay')

        ctx.effect(() => ctx.contextMenus.register({
          id: 'session.delete',
          target: 'session',
          order: 700,
          resolve: (target) => [{
            id: 'delete',
            label: t('menu.delete'),
            icon: { key: `${NS}.trash` },
            danger: true,
            afterContent: true,
            separatorBefore: true,
            run: () => {
              requests.set({ sessionId: target.sessionId, title: target.displayTitle })
            },
          }],
        }), 'session-delete: session menu action')

        ctx.effect(() => () => {
          disposed = true
          requests.set(null)
        }, 'session-delete: teardown')
      },
    }
  },
})
