const OFFLINE_ACCESS = 'offline_access'

interface ResourceMetadata { authorization_servers?: string[], scopes_supported?: string[] }
interface AuthorizationServerMetadata { scopes_supported?: string[] }

async function readJson<T>(fetchFn: typeof fetch, urls: readonly URL[]): Promise<T | null> {
  for (const url of urls) {
    const response = await fetchFn(url, { headers: { accept: 'application/json' } }).catch(() => null)
    const body = response?.ok ? await response.json().catch(() => null) : null
    if (body && typeof body === 'object') return body as T
  }
  return null
}

/** RFC 8414 puts the well-known name before the issuer's path; OpenID Connect also has it after. */
function authorizationServerMetadataUrls(issuer: string): URL[] {
  const { origin, pathname } = new URL(issuer)
  const path = pathname.replace(/\/$/, '')
  return [
    `${origin}/.well-known/oauth-authorization-server${path}`,
    `${origin}/.well-known/openid-configuration${path}`,
    ...(path ? [`${origin}${path}/.well-known/openid-configuration`] : []),
  ].map(url => new URL(url))
}

/**
 * The scope to ask a person for, or undefined to leave it to the SDK. Many servers issue a refresh
 * token only when asked for `offline_access`, and may say they support that nowhere but in the
 * authorization server's metadata: a resource is told not to list it among its own scopes. The SDK
 * neither reads that nor, when authorization starts from a button, sees the 401 naming the scopes.
 */
export async function authorizationScope(serverUrl: string, fetchFn: typeof fetch): Promise<string | undefined> {
  const server = new URL(serverUrl)
  const refused = await fetchFn(server, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'accept': 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'ping' }),
  }).catch(() => null)
  const challenge = refused?.status === 401 ? refused.headers.get('www-authenticate') ?? '' : ''
  await refused?.body?.cancel()
  const param = (name: string) => challenge.match(new RegExp(`(?:^|[,\\s])${name}="([^"]*)"`, 'i'))?.[1]

  // As the SDK does: metadata named by the challenge is followed only on the server's own origin.
  const named = URL.parse(param('resource_metadata') ?? '')
  const resource = await readJson<ResourceMetadata>(fetchFn, [
    ...(named?.origin === server.origin ? [named] : []),
    new URL(`/.well-known/oauth-protected-resource${server.pathname.replace(/\/$/, '')}`, server),
    new URL('/.well-known/oauth-protected-resource', server),
  ])
  const scope = param('scope') || resource?.scopes_supported?.join(' ')
  // Asking for offline access alone would replace whatever the server grants by default.
  if (!scope) return undefined
  const issuer = URL.parse(resource?.authorization_servers?.[0] ?? server.origin)
  const metadata = issuer && await readJson<AuthorizationServerMetadata>(fetchFn, authorizationServerMetadataUrls(issuer.href))
  const offline = metadata?.scopes_supported?.includes(OFFLINE_ACCESS) && !scope.split(' ').includes(OFFLINE_ACCESS)
  return offline ? `${scope} ${OFFLINE_ACCESS}` : scope
}

/** Whether a client registered for `registered` may ask for `wanted`; not knowing counts as no. */
export function scopeCovers(registered: string | undefined, wanted: string | undefined): boolean {
  if (!wanted) return true
  const allowed = new Set(registered?.split(' '))
  return wanted.split(' ').every(scope => allowed.has(scope))
}
