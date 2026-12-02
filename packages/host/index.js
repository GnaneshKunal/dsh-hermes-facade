/**
 * dsh-facade-host: the DeepSeek Harness side of every dsh facade.
 *
 * Not a cordis plugin. Each facade plugin (dsh-hermes-facade,
 * dsh-opencode-facade) calls createDshHost(ctx) in its own apply() and gets
 * an in-process adapter over ctx.typertGateway plus the approval and question
 * waterfalls. Two facades in one host each hold their own adapter: an
 * approval goes to the facade whose client is watching that session, and
 * otherwise falls through to the next listener and finally the web GUI.
 *
 * @module dsh-facade-host
 */

export * from './src/host.mjs'
export * from './src/auth.mjs'
export * from './src/sse.mjs'
export * from './src/log.mjs'
export * from './src/secrets.mjs'
