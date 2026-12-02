import { afterEach, describe, expect, it, vi } from 'vitest'

async function load(clientBuild: string) {
  vi.stubEnv('BUILD_VERSION', clientBuild)
  vi.resetModules()
  return await import('@/client/lib/build-version')
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('noticeServerBuild', () => {
  it('prompts once when the Worker was built from another commit', async () => {
    const { noticeServerBuild, serverOutdated } = await load('aaa')
    noticeServerBuild('bbb')
    expect(serverOutdated.value).toBe(true)
  })

  it('stays quiet on the same build, and whenever either side is a dev build', async () => {
    const { noticeServerBuild, serverOutdated } = await load('aaa')
    noticeServerBuild('aaa')
    noticeServerBuild('dev')
    noticeServerBuild(undefined)
    expect(serverOutdated.value).toBe(false)
    const dev = await load('dev')
    dev.noticeServerBuild('bbb')
    expect(dev.serverOutdated.value).toBe(false)
  })

  it('announces a failed chunk as an update only when the server confirms a newer build', async () => {
    const { verifyAfterChunkFailure, serverOutdated } = await load('aaa')
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('network down') }))
    await verifyAfterChunkFailure()
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { headers: { 'x-only-chat-build': 'aaa' } })))
    await verifyAfterChunkFailure()
    expect(serverOutdated.value).toBe(false)
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { headers: { 'x-only-chat-build': 'bbb' } })))
    await verifyAfterChunkFailure()
    expect(serverOutdated.value).toBe(true)
  })
})
