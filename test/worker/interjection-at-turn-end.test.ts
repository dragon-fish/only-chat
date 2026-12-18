import { env } from 'cloudflare:workers'
import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { createDb } from '@/server/db/client'
import { models, providerInterfaces, providers } from '@/server/db/schema'
import { encryptSecret } from '@/server/plugins/llm/crypto'
import { MOCK_BASE_URL } from '@/server/plugins/mock-provider/constants'
import { listMessages } from '@/server/plugins/hub/conversations'
import { ensureTestUser as seedTestUser } from './auth-helper'
import { connect } from './ws-helper'

/**
 * Queued during a turn's last step, a message has no step boundary left to reach the model at. It
 * used to be dropped with the job while the composer kept showing it as queued, and withdrawing it
 * then found nothing: the words were gone. A finished turn says it; a stopped one hands it back.
 */
async function seedMockProvider(): Promise<number> {
  const db = createDb(env.DB)
  await seedTestUser(db)
  const [provider] = await db.insert(providers).values({
    user_id: 1, name: 'Mock (local)',
    api_key: await encryptSecret(env.KEY_ENCRYPTION_SECRET, 'unused'), enabled: true, created_at: 0,
  }).returning()
  const [iface] = await db.insert(providerInterfaces).values({
    provider_id: provider!.id, protocol: 'responses', base_url: MOCK_BASE_URL, native_files: false, created_at: 0,
  }).returning()
  await db.update(providers).set({ default_interface_id: iface!.id }).where(eq(providers.id, provider!.id))
  await db.insert(models).values({
    provider_id: provider!.id, model_id: 'mock-text', metadata_resolved: {}, enabled: true, sort: 0,
  })
  return provider!.id
}

describe('a message queued during the last step', () => {
  it('is said once the turn finishes', async () => {
    const providerId = await seedMockProvider()
    const c = await connect(await seedTestUser())
    // One text-only step, slow enough that the interjection lands while it streams.
    c.ws.send(JSON.stringify({
      type: 'send', conversation_id: null, parent_id: null,
      parts: [{ type: 'text', text: '/content@50 20' }],
      provider_id: providerId, model_id: 'mock-text',
    }))
    const created = await c.next('message.created') as { message: { conversation_id: number } }
    const conversationId = created.message.conversation_id
    c.ws.send(JSON.stringify({
      type: 'interject', conversation_id: conversationId,
      parts: [{ type: 'text', text: '/content 听见了' }],
    }))

    // The first reply, then the one answering what was queued.
    await c.nextAfter('message.done', 2)
    const rows = await listMessages(createDb(env.DB), conversationId, 1)
    expect(rows.map(row => row.role)).toEqual(['user', 'assistant', 'user', 'assistant'])
    expect(rows[2]!.parts).toMatchObject([{ type: 'text', text: '/content 听见了' }])
    const said = rows[3]!.parts.filter(part => part.type === 'text').map(part => part.text).join('')
    expect(said).toContain('听见了')
  })

  it('goes back to the box when the turn is stopped', async () => {
    const providerId = await seedMockProvider()
    const c = await connect(await seedTestUser())
    c.ws.send(JSON.stringify({
      type: 'send', conversation_id: null, parent_id: null,
      parts: [{ type: 'text', text: '/content@50 40' }],
      provider_id: providerId, model_id: 'mock-text',
    }))
    const created = await c.next('message.created') as { message: { conversation_id: number } }
    const conversationId = created.message.conversation_id
    c.ws.send(JSON.stringify({
      type: 'interject', conversation_id: conversationId,
      parts: [{ type: 'text', text: '先别说了' }],
    }))
    await c.next('interject.stash')
    c.ws.send(JSON.stringify({ type: 'stop', conversation_id: conversationId }))

    const back = await c.next('interject.withdrawn') as { parts: unknown[] }
    expect(back.parts).toMatchObject([{ type: 'text', text: '先别说了' }])
    const rows = await listMessages(createDb(env.DB), conversationId, 1)
    expect(rows.map(row => row.role)).toEqual(['user', 'assistant'])
  })
})
