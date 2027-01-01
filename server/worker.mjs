// Keeps people signed in to their own Google Drive on the web.
// Google only lets a server hold the long-lived key, so this swaps the sign-in code for it and hands it
// straight back to the same browser, encrypted, in a cookie that page scripts can't read.
// Nothing is stored here, and notes never pass through: the browser talks to Google Drive directly.
const TOKEN = 'https://oauth2.googleapis.com/token', REVOKE = 'https://oauth2.googleapis.com/revoke'
const COOKIE = '__Host-sekanote', DAYS = 180
const reply = (status, data = {}, headers = {}) => Response.json(data, {status, headers: {'cache-control': 'no-store', ...headers}})
const b64 = b => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const unb64 = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0))

async function cookieKey(env) {
  if (!env.COOKIE_KEY || env.COOKIE_KEY.length < 32) throw Error('COOKIE_KEY is missing')
  const raw = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('sekanote-cookie/' + env.COOKIE_KEY))
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt'])
}
async function lock(env, text) {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const body = new Uint8Array(await crypto.subtle.encrypt({name: 'AES-GCM', iv}, await cookieKey(env), new TextEncoder().encode(text)))
  return b64(new Uint8Array([...iv, ...body]))
}
async function unlock(env, req) {
  const raw = (req.headers.get('cookie') || '').split(/;\s*/).find(c => c.startsWith(COOKIE + '='))?.slice(COOKIE.length + 1)
  if (!raw) return null
  const key = await cookieKey(env)
  try {
    const bytes = unb64(raw)
    return new TextDecoder().decode(await crypto.subtle.decrypt({name: 'AES-GCM', iv: bytes.slice(0, 12)}, key, bytes.slice(12)))
  } catch { return null }
}
const setCookie = (value, age) => ({'set-cookie': `${COOKIE}=${value}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${age}`})
const ask = (env, url, data) => fetch(url, {method: 'POST', body: new URLSearchParams(data), signal: AbortSignal.timeout(15000)})
const client = env => ({client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET})
const access = t => ({access_token: t.access_token, expires_in: t.expires_in})

async function google(req, env) {
  if (req.method !== 'POST') return reply(405)
  // Only our own page can send this header with a matching origin.
  if (req.headers.get('x-sekanote') !== '1' || req.headers.get('origin') !== new URL(req.url).origin) return reply(403)
  const who = req.headers.get('cf-connecting-ip') || 'local'
  if (env.SIGNIN_LIMIT && !(await env.SIGNIN_LIMIT.limit({key: who})).success) return reply(429)
  const text = await req.text()
  if (text.length > 4000) return reply(413)
  let v
  try { v = JSON.parse(text) } catch { return reply(400) }
  const url = env.TOKEN_URL || TOKEN
  if (v?.action === 'signin') {
    if (typeof v.code !== 'string' || !v.code) return reply(400)
    const r = await ask(env, url, {...client(env), code: v.code, grant_type: 'authorization_code', redirect_uri: 'postmessage'})
    if (!r.ok) return reply(401)
    const t = await r.json()
    return reply(200, access(t), t.refresh_token ? setCookie(await lock(env, t.refresh_token), DAYS * 86400) : {})
  }
  if (v?.action === 'refresh') {
    const refresh_token = await unlock(env, req)
    if (!refresh_token) return reply(401)
    const r = await ask(env, url, {...client(env), refresh_token, grant_type: 'refresh_token'})
    // 400/401 means access was removed or ran out; anything else is Google having trouble, so keep the cookie.
    if (r.status === 400 || r.status === 401) return reply(401, {}, setCookie('', 0))
    if (!r.ok) return reply(502)
    return reply(200, access(await r.json()))
  }
  if (v?.action === 'signout') {
    const token = await unlock(env, req)
    if (token) await ask(env, env.REVOKE_URL || REVOKE, {token}).catch(() => {})
    return reply(200, {}, setCookie('', 0))
  }
  return reply(400)
}

export default {
  async fetch(req, env) {
    const {pathname} = new URL(req.url)
    if (pathname === '/api/google') return google(req, env).catch(() => reply(502))
    if (pathname.startsWith('/api/')) return reply(404)
    return env.ASSETS.fetch(req)
  }
}
