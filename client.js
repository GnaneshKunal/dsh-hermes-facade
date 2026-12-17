/*
 * The facade's page in DSH's Settings: which voice reads replies on the phone.
 * It talks to src/settings-api.mjs on this page's own origin.
 */
window.__ModuleLoader__.load({
  id: 'dsh-hermes-facade',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const API = '/__hermes-facade/voice'

    const color = name => 'var(--dsw-alias-' + name + ')'
    const box = { border: '1px solid ' + color('border-l2'), borderRadius: 'var(--dsw-radius-md)' }
    const field = {
      ...box, width: '100%', boxSizing: 'border-box', height: 36, padding: '0 10px', fontSize: 14,
      color: color('label-primary'), background: color('bg-layer-2'),
    }
    const muted = { color: color('label-secondary'), fontSize: 13, lineHeight: '20px', margin: 0 }
    const heading = { fontSize: 14, fontWeight: 600, margin: '20px 0 6px', display: 'block' }

    /** Call the API; a refusal throws its own message. */
    async function call(path, body) {
      const response = await fetch(API + path, body === undefined ? undefined : {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      })
      const reply = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(reply.error || 'DSH answered HTTP ' + response.status + '.')
      return reply
    }

    function Button({ primary, style, ...props }) {
      return h('button', {
        type: 'button',
        ...props,
        style: {
          ...box, height: 32, padding: '0 12px', fontSize: 13, flex: 'none',
          cursor: props.disabled ? 'not-allowed' : 'pointer', opacity: props.disabled ? 0.4 : 1,
          color: color(primary ? 'label-primary-foreground' : 'label-primary'),
          background: primary ? color('button-primary-fill') : 'transparent', ...style,
        },
      })
    }

    function VoicePage() {
      const [data, setData] = React.useState(null)
      const [model, setModel] = React.useState('')
      const [voice, setVoice] = React.useState('')
      const [filter, setFilter] = React.useState('')
      /** '' when idle, 'save', or 'play:<voice>'. */
      const [busy, setBusy] = React.useState('')
      const [notice, setNotice] = React.useState(null)
      const audio = React.useRef(null)

      const load = React.useCallback(async () => {
        try {
          const reply = await call('')
          setData(reply)
          setModel(reply.current.model)
          setVoice(reply.current.voice)
          setNotice(null)
        } catch (error) {
          setNotice({ bad: true, text: error.message })
        }
      }, [])
      React.useEffect(() => {
        void load()
        return () => audio.current?.pause()
      }, [load])

      if (data === null) {
        return h('section', null,
          h('h2', { style: { fontSize: 18, margin: '0 0 8px' } }, 'Hermes Facade'),
          h('p', { style: muted, role: 'status' }, notice === null ? 'Loading…' : notice.text),
          notice !== null && h(Button, { onClick: load, style: { marginTop: 12 } }, 'Try again'))
      }

      const row = data.models.find(entry => entry.id === model)
      const voices = row ? row.voices : []
      const shown = voices.filter(name => name.toLowerCase().includes(filter.trim().toLowerCase()))
      const inUse = data.current.model === model && data.current.voice === voice
      const pickModel = id => {
        const next = data.models.find(entry => entry.id === id)
        setModel(id)
        setFilter('')
        setNotice(null)
        setVoice(data.current.model === id ? data.current.voice : (next.voices[0] || ''))
      }
      const run = async (name, work) => {
        setBusy(name)
        setNotice(null)
        try { await work() } catch (error) { setNotice({ bad: true, text: error.message }) } finally { setBusy('') }
      }
      const play = name => run('play:' + name, async () => {
        audio.current?.pause()
        // Made before the wait, so the browser ties the sound to this click.
        const player = new Audio()
        audio.current = player
        const reply = await call('/sample', { model, voice: name })
        if (audio.current !== player) return
        player.src = reply.audio
        await player.play()
      })
      const save = (path, body) => run('save', async () => {
        const reply = await call(path, body)
        setData({ ...data, current: reply.current })
        setModel(reply.current.model)
        setVoice(reply.current.voice)
        setNotice({ text: reply.message })
      })
      const playLabel = name => (busy === 'play:' + name ? 'Loading…' : 'Play')
      const own = data.models.filter(entry => entry.id.startsWith('dsh/'))
      const routed = data.models.filter(entry => !entry.id.startsWith('dsh/'))
      const options = rows => rows.map(entry => h('option', { key: entry.id, value: entry.id }, entry.name))

      return h('section', null,
        h('h2', { style: { fontSize: 18, margin: '0 0 8px' } }, 'Hermes Facade'),
        h('p', { style: muted },
          'The voice that reads replies on your phone. In Redde, choose Settings → Voice → Hermes to hear it.'),
        h('label', { htmlFor: 'hermes-facade-model', style: heading }, 'Model'),
        h('select', { id: 'hermes-facade-model', value: row ? model : '', style: field, disabled: busy !== '', onChange: event => pickModel(event.target.value) },
          !row && h('option', { value: '', disabled: true }, model + ' (not on offer)'),
          own.length > 0 && h('optgroup', { label: 'Built into DSH' }, options(own)),
          routed.length > 0 && h('optgroup', { label: 'OpenRouter' }, options(routed))),
        h('p', { style: { ...muted, marginTop: 6 } }, model.startsWith('dsh/')
          ? 'Spoken text goes to the speech provider DSH is set up with, billed to that account.'
          : 'Spoken text goes to OpenRouter and the model\'s provider, billed to your OpenRouter key.'),

        h('span', { style: heading }, 'Voice'),
        voices.length === 0 && h('div', { style: { display: 'flex', gap: 12, alignItems: 'center' } },
          h('p', { style: { ...muted, flex: 1 } }, 'This model has no voices to choose from.'),
          h(Button, { disabled: busy !== '' || !row, onClick: () => play('') }, playLabel(''))),
        voices.length > 8 && h('input', {
          type: 'search', value: filter, placeholder: 'Search ' + voices.length + ' voices', 'aria-label': 'Search voices',
          style: { ...field, marginBottom: 8 }, onChange: event => setFilter(event.target.value),
        }),
        voices.length > 0 && h('div', { role: 'radiogroup', 'aria-label': 'Voice', style: { ...box, maxHeight: 320, overflowY: 'auto' } },
          shown.length === 0 && h('p', { style: { ...muted, padding: 12 } }, 'No voice matches.'),
          shown.map(name => h('div', {
            key: name,
            style: { display: 'flex', alignItems: 'center', gap: 8, padding: '4px 8px 4px 12px', background: name === voice ? color('interactive-bg-hover') : 'transparent' },
          },
          h('label', { style: { display: 'flex', alignItems: 'center', gap: 8, flex: 1, minWidth: 0, fontSize: 14, cursor: 'pointer' } },
            h('input', { type: 'radio', name: 'hermes-facade-voice', checked: name === voice, disabled: busy !== '', onChange: () => { setVoice(name); setNotice(null) } }),
            h('span', { style: { overflowWrap: 'anywhere' } }, name),
            data.current.model === model && data.current.voice === name && h('span', { style: { ...muted, fontSize: 12 } }, 'In use')),
          h(Button, { 'aria-label': 'Play ' + name, disabled: busy !== '', onClick: () => play(name) }, playLabel(name))))),

        h('div', { style: { display: 'flex', gap: 8, marginTop: 16 } },
          h(Button, { primary: true, disabled: busy !== '' || inUse || !row, onClick: () => save('', { model, voice }) },
            busy === 'save' ? 'Checking…' : 'Use this voice'),
          h(Button, { disabled: busy !== '', onClick: () => save('/reset', {}) }, 'Reset to default')),
        h('p', { role: 'status', style: { ...muted, minHeight: 20, marginTop: 10, color: color(notice && notice.bad ? 'state-error-primary' : 'label-secondary') } },
          notice === null ? '' : notice.text))
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('settings.section', () =>
          ctx.slots.register({ name: 'settings.section', id: 'hermes-facade', order: 13, label: () => 'Hermes Facade' }, VoicePage))
      },
    }
  },
})
