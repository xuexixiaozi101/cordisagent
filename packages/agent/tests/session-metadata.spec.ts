import { describe, expect, it } from 'vitest'
import { Context } from 'cordis'
import {
  createUserMessage,
  summarizeSession,
} from '../src/index.js'
import { mountServices } from './helpers.js'

describe('session metadata', () => {
  it('persists names and labels as non-context events', async () => {
    const ctx = new Context()
    await mountServices(ctx)
    const session = ctx.sessions.create('meta-1')
    const user = session.append('user/message', { turn: 0, message: createUserMessage('first question') })

    session.setName('My session')
    session.setLabel(user.id, 'checkpoint')
    expect(session.name()).toBe('My session')
    expect(session.labels().get(user.id)).toBe('checkpoint')
    expect(session.deriveMessages().map(message => message.role)).toEqual(['user'])

    const summary = summarizeSession('meta-1', session.events)
    expect(summary.name).toBe('My session')
    expect(summary.title).toBe('My session')

    session.setLabel(user.id, null)
    expect(session.labels().has(user.id)).toBe(false)
    await ctx.fiber.dispose()
  })
})
