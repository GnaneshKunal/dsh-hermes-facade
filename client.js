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
      /** The API's answer for the provider on screen. */
      const [data, setData] = React.useState(null)
      const [model, setModel] = React.useState('')
      const [voice, setVoice] = React.useState('')
      /** Whether the model name is typed instead of picked. */
      const [typing, setTyping] = React.useState(false)
      const [filter, setFilter] = React.useState('')
      /** '' when idle, 'load', 'save', or 'play:<voice>'. */
      const [busy, setBusy] = React.useState('')
      const [notice, setNotice] = React.useState(null)
      const audio = React.useRef(null)

      const show = reply => {
        const rows = reply.models || []
        const mine = reply.current.provider === reply.provider
        // Keep the model across providers that both have it: only the key differs.
        const row = rows.find(entry => entry.id === reply.current.model) || (mine ? undefined : rows[0])
        const id = row ? row.id : (mine ? reply.current.model : '')
        setData(reply)
        setModel(id)
        setTyping(row === undefined && (reply.models === null || id !== ''))
        setVoice(mine || (row && row.voices.includes(reply.current.voice)) ? reply.current.voice : (row && row.voices[0]) || '')
        setFilter('')
      }
      const run = async (name, work) => {
        setBusy(name)
        setNotice(null)
        try { await work() } catch (error) { setNotice({ bad: true, text: error.message }) } finally { setBusy('') }
      }
      const load = provider => run('load', async () => {
        const reply = await call(provider === undefined ? '' : '?provider=' + encodeURIComponent(provider))
        show(reply)
        if (reply.problem) setNotice({ bad: true, text: reply.problem })
      })
      React.useEffect(() => {
        void load()
        return () => { if (audio.current) audio.current.pause() }
      }, [])

      const title = h('h2', { style: { fontSize: 18, margin: '0 0 8px' } }, 'Hermes Facade')
      if (data === null) {
        return h('section', null, title,
          h('p', { style: muted, role: 'status' }, notice === null ? 'Loading…' : notice.text),
          notice !== null && h(Button, { onClick: () => load(), style: { marginTop: 12 } }, 'Try again'))
      }

      const { current, provider } = data
      const models = data.models || []
      const row = typing ? undefined : models.find(entry => entry.id === model)
      const voices = row ? row.voices : []
      const shown = voices.filter(name => name.toLowerCase().includes(filter.trim().toLowerCase()))
      const using = name => current.provider === provider && current.model === model && current.voice === name
      const idle = busy === ''
      const pickModel = id => {
        setNotice(null)
        setFilter('')
        setTyping(id === '')
        const next = models.find(entry => entry.id === id)
        setModel(id)
        setVoice(next === undefined ? '' : current.model === id && next.voices.includes(current.voice) ? current.voice : next.voices[0] || '')
      }
      const play = name => run('play:' + name, async () => {
        if (audio.current) audio.current.pause()
        // Made before the wait, so the browser ties the sound to this click.
        const player = new Audio()
        audio.current = player
        const reply = await call('/sample', { provider, model, voice: name })
        if (audio.current !== player) return
        player.src = reply.audio
        await player.play()
      })
      const save = (path, body) => run('save', async () => {
        const reply = await call(path, body)
        show(await call('?provider=' + encodeURIComponent(reply.current.provider)))
        setNotice({ text: reply.message })
      })
      const playLabel = name => (busy === 'play:' + name ? 'Loading…' : 'Play')

      return h('section', null, title,
        h('p', { style: muted },
          'The voice that reads replies on your phone. In Redde, choose Settings → Voice → Hermes to hear it.'),

        h('label', { htmlFor: 'hermes-facade-provider', style: heading }, 'Provider'),
        h('select', { id: 'hermes-facade-provider', value: provider, style: field, disabled: !idle, onChange: event => load(event.target.value) },
          !data.providers.some(entry => entry.id === provider) && h('option', { value: provider }, provider + ' (not available)'),
          data.providers.map(entry => h('option', { key: entry.id, value: entry.id }, entry.name))),
        h('p', { style: { ...muted, marginTop: 6 } }, 'Uses the key DSH already has for it. Spoken text goes to this provider, billed to that key.'),

        h('label', { htmlFor: 'hermes-facade-model', style: heading }, 'Model'),
        models.length > 0 && h('select', { id: 'hermes-facade-model', value: typing ? '' : model, style: field, disabled: !idle, onChange: event => pickModel(event.target.value) },
          models.map(entry => h('option', { key: entry.id, value: entry.id }, entry.name)),
          provider !== 'dsh' && h('option', { value: '' }, 'Type a model name…')),
        typing && h('input', {
          id: models.length > 0 ? undefined : 'hermes-facade-model', 'aria-label': 'Model name', value: model, placeholder: 'Model name, for example gpt-4o-mini-tts',
          style: { ...field, marginTop: models.length > 0 ? 8 : 0 }, disabled: !idle, onChange: event => setModel(event.target.value),
        }),
        typing && models.length > 0 && model.trim() !== '' && h('p', { style: { ...muted, marginTop: 6 } },
          'Not in the list of speech models this key can use, so it may be refused.'),
        data.models === null && h('p', { style: { ...muted, marginTop: 6 } }, 'This provider does not list speech models, so type the names it uses.'),

        h('span', { style: heading }, 'Voice'),
        typing && h('div', { style: { display: 'flex', gap: 8, alignItems: 'center' } },
          h('input', { 'aria-label': 'Voice name', value: voice, placeholder: 'Voice name, if the model needs one', style: { ...field, flex: 1 }, disabled: !idle, onChange: event => setVoice(event.target.value) }),
          h(Button, { disabled: !idle || model.trim() === '', onClick: () => play(voice) }, playLabel(voice))),
        row && voices.length === 0 && h('div', { style: { display: 'flex', gap: 12, alignItems: 'center' } },
          h('p', { style: { ...muted, flex: 1 } }, 'This model has no voices to choose from.'),
          h(Button, { disabled: !idle, onClick: () => play('') }, playLabel(''))),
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
            h('input', { type: 'radio', name: 'hermes-facade-voice', checked: name === voice, disabled: !idle, onChange: () => { setVoice(name); setNotice(null) } }),
            h('span', { style: { overflowWrap: 'anywhere' } }, name),
            using(name) && h('span', { style: { ...muted, fontSize: 12 } }, 'In use')),
          h(Button, { 'aria-label': 'Play ' + name, disabled: !idle, onClick: () => play(name) }, playLabel(name))))),

        h('div', { style: { display: 'flex', gap: 8, marginTop: 16 } },
          h(Button, { primary: true, disabled: !idle || model.trim() === '' || using(voice), onClick: () => save('', { provider, model, voice }) },
            busy === 'save' ? 'Checking…' : 'Use this voice'),
          h(Button, { disabled: !idle, onClick: () => save('/reset', {}) }, 'Reset to default')),
        h('p', { role: 'status', style: { ...muted, minHeight: 20, marginTop: 10, color: color(notice && notice.bad ? 'state-error-primary' : 'label-secondary') } },
          busy === 'load' ? 'Loading…' : notice === null ? '' : notice.text))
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
