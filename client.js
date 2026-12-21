// DSH 星枢记忆 · 网页客户端半边
// 注册 DSH Web 侧栏面板和主视图；主视图内嵌同源的星图/星册面板页面。
// 真正的内容在 src/panel/ui/index.html（4399 本地面板），由宿主路由 /dsh-memory-xingshu 代理提供。
window.__ModuleLoader__.load({
  id: 'dsh-memory-xingshu',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    function Icon(props) {
      const size = (props && props.size) || 18
      return h('svg', {
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round',
        style: { opacity: props && props.active ? 1 : 0.72 },
      },
        h('path', { d: 'M12 3l1.7 5.1L19 9.5l-4.4 3.1L15.9 18 12 14.9 8.1 18l1.3-5.4L5 9.5l5.3-1.4L12 3z' }),
        h('circle', { cx: 19.5, cy: 5, r: 1.2, fill: 'currentColor', stroke: 'none' })
      )
    }

    function Panel(props) {
      const ctx = props && props.ctx
      const scope = props && props.scope
      const sid = scope && scope.sessionId ? `?sid=${encodeURIComponent(scope.sessionId)}` : ''
      const src = `/dsh-memory-xingshu/${sid}`
      return h('div', { style: { position: 'absolute', inset: 0, background: '#04060f', overflow: 'hidden' } },
        h('iframe', {
          src,
          title: '星枢记忆',
          style: { width: '100%', height: '100%', border: 0, display: 'block', background: '#04060f' },
          allow: 'clipboard-read; clipboard-write',
        })
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register(
            { name: 'sidebar.panellist', id: 'memory-xingshu', order: 21, label: () => '星枢记忆' },
            Icon
          )
        )
        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: 'memory-xingshu' }, Panel))
      },
    }
  },
})
