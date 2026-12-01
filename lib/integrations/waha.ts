import { createHmac, timingSafeEqual } from 'crypto'

const WAHA_URL = process.env.WAHA_URL?.trim()
const WAHA_API_KEY = process.env.WAHA_API_KEY?.trim()
const WAHA_WEBHOOK_SECRET = process.env.WAHA_WEBHOOK_SECRET?.trim()
const WAHA_SESSION = process.env.WAHA_SESSION?.trim() || 'default'

export function isWahaConfigured(): boolean {
  return Boolean(WAHA_URL && WAHA_API_KEY)
}

// WAHA talks to WhatsApp over a socket that can stall without closing. An
// un-timed fetch then holds our request open until the proxy in front of us
// gives up with a 502 — which, for an inbound webhook, means the sender marks
// our endpoint dead and drops the event. Always bound the call.
const WAHA_TIMEOUT_MS = 15_000

// Sending sits inside an inbound webhook request, so it has to finish before
// the gateway in front of us gives up. ForRealFunding's delivery log puts that
// cutoff at ~10.3–11.1s (every 502 landed there) while healthy deliveries
// finished in 2.2–3.5s, so bound a send well under the cutoff: we would rather
// record a failed send and answer 200 than be cut off mid-request.
const WAHA_SEND_TIMEOUT_MS = 8_000

async function wahaFetch(path: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<Response> {
  if (!WAHA_URL || !WAHA_API_KEY) throw new Error('WAHA not configured')
  const { timeoutMs = WAHA_TIMEOUT_MS, ...rest } = init
  try {
    return await fetch(`${WAHA_URL}${path}`, {
      ...rest,
      cache: 'no-store',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        'Content-Type': 'application/json',
        'X-Api-Key': WAHA_API_KEY,
        ...(init.headers ?? {}),
      },
    })
  } catch (err) {
    if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      throw new Error(`WAHA request to ${path} timed out after ${timeoutMs}ms`)
    }
    throw err
  }
}

export async function sendGroupText(groupJid: string, text: string): Promise<void> {
  const res = await wahaFetch(`/api/sendText`, {
    method: 'POST',
    timeoutMs: WAHA_SEND_TIMEOUT_MS,
    body: JSON.stringify({ session: WAHA_SESSION, chatId: groupJid, text }),
  })
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw new Error(`WAHA sendText failed ${res.status}: ${body.slice(0, 200)}`)
  }
}

export async function startTyping(chatId: string): Promise<void> {
  try {
    await wahaFetch(`/api/startTyping`, {
      method: 'POST',
      body: JSON.stringify({ session: WAHA_SESSION, chatId }),
    })
  } catch (err) {
    console.error('[waha] startTyping failed', err)
  }
}

export async function stopTyping(chatId: string): Promise<void> {
  try {
    await wahaFetch(`/api/stopTyping`, {
      method: 'POST',
      body: JSON.stringify({ session: WAHA_SESSION, chatId }),
    })
  } catch (err) {
    console.error('[waha] stopTyping failed', err)
  }
}

export interface WahaGroup {
  id: string
  name: string
  participants: number
}

export async function listGroups(): Promise<WahaGroup[]> {
  const res = await wahaFetch(`/api/${WAHA_SESSION}/groups?limit=200`)
  if (!res.ok) return []
  const data: any = await res.json().catch(() => null)
  if (!data) return []
  const rows: any[] = Array.isArray(data) ? data : Object.values(data)
  return rows.map((g: any) => ({
    id: typeof g.id === 'string' ? g.id : (g.id?._serialized ?? ''),
    name: g.subject ?? g.name ?? (typeof g.id === 'string' ? g.id : g.id?._serialized ?? ''),
    participants: typeof g.size === 'number'
      ? g.size
      : Array.isArray(g.participants) ? g.participants.length : (g.groupMetadata?.participants?.length ?? 0),
  })).filter((g) => g.id.endsWith('@g.us'))
}

export interface WahaSessionStatus {
  status: string
  qr?: string
}

/**
 * The session's own account of itself: engine, and the `statuses` history WAHA
 * keeps. The history is the thing worth reading when a session never leaves
 * STARTING — it shows whether it ever reached SCAN_QR_CODE at all, which
 * separates "WhatsApp never offered a QR" from "we never asked for one".
 */
export async function getSessionDiagnostics(): Promise<Record<string, unknown> | null> {
  const res = await wahaFetch(`/api/sessions/${WAHA_SESSION}`, { timeoutMs: 8_000 }).catch(
    () => null
  )
  if (!res || !res.ok) return null
  const data: any = await res.json().catch(() => null)
  if (!data) return null
  return {
    status: data.status ?? null,
    engine: data.engine?.engine ?? data.engine ?? null,
    statuses: Array.isArray(data.statuses) ? data.statuses.slice(-12) : null,
    me: data.me?.id ?? null,
  }
}

export async function getSessionStatus(timeoutMs?: number): Promise<WahaSessionStatus | null> {
  const res = await wahaFetch(`/api/sessions/${WAHA_SESSION}`, timeoutMs ? { timeoutMs } : {}).catch(
    () => null
  )
  if (!res || !res.ok) return null
  const data: any = await res.json().catch(() => null)
  if (!data) return null
  return { status: data.status ?? 'UNKNOWN' }
}

let _botIdCache: { id: string; phone: string; lid: string } | null = null

export async function getBotIdentity(): Promise<{ id: string; phone: string; lid: string } | null> {
  if (_botIdCache) return _botIdCache
  const res = await wahaFetch(`/api/sessions/${WAHA_SESSION}`)
  if (!res.ok) return null
  const data: any = await res.json().catch(() => null)
  const me = data?.me
  if (!me) return null
  const rawId: string = me.id ?? ''
  const phone = rawId.split('@')[0].replace(/^\+/, '')
  const lid = (me.lid ?? '').split('@')[0]
  _botIdCache = { id: rawId, phone, lid }
  return _botIdCache
}

export async function getSessionQr(): Promise<string | null> {
  const res = await wahaFetch(`/api/${WAHA_SESSION}/auth/qr?format=image`)
  if (!res.ok) return null
  const buf = await res.arrayBuffer()
  return `data:image/png;base64,${Buffer.from(buf).toString('base64')}`
}

/**
 * Open a fresh pairing window and wait for it to reach SCAN_QR_CODE.
 *
 * Uses logout, NOT restart. WAHA keeps the previous device credentials on disk,
 * and a restart simply replays them ("logging in… passive: true"). Once the
 * device has been unlinked from the phone — or the credentials have otherwise
 * expired — WhatsApp rejects that login and the session drops to FAILED within
 * seconds, without ever issuing a QR. Restarting again just repeats it.
 *
 * Logging out clears the stored credentials, so the session comes back up
 * unauthenticated and issues a QR (observed: ~5s). A WORKING session is left
 * alone, since logging that out would disconnect a healthy bot.
 *
 * Session config (webhooks, HMAC key, NOWEB store) survives, and group→company
 * mappings live in our own database keyed by groupJid — neither is touched.
 */
/** States where re-pairing is pointless or destructive, so we only wait. */
/** Whole reconnect must answer inside this, so the UI never hangs. */
const RECONNECT_BUDGET_MS = 55_000
/** A status read during the poll is cheap; never let one eat the budget. */
const POLL_READ_TIMEOUT_MS = 4_000

/** What one lifecycle call actually did, so a failure is visible, not guessed. */
export interface SessionStep {
  action: string
  ok: boolean
  httpStatus: number | null
  detail: string | null
}

/** Fire a session lifecycle call, recording the outcome rather than throwing. */
async function sessionAction(action: 'stop' | 'logout' | 'start'): Promise<SessionStep> {
  // Tighter than the default: three of these run before the poll, and the whole
  // reconnect has to answer inside RECONNECT_BUDGET_MS.
  const res = await wahaFetch(`/api/sessions/${WAHA_SESSION}/${action}`, {
    method: 'POST',
    timeoutMs: 8_000,
  }).catch((err) => {
    const detail = err instanceof Error ? err.message : String(err)
    console.warn(`[waha] ${action} threw`, detail)
    return { threw: detail } as const
  })

  if ('threw' in res) return { action, ok: false, httpStatus: null, detail: res.threw }

  // WAHA puts the reason in the body; without it a refusal is just a number.
  const detail = res.ok ? null : await res.text().then((t) => t.slice(0, 300)).catch(() => null)
  if (!res.ok) console.warn(`[waha] ${action} refused`, res.status, detail)
  return { action, ok: res.ok, httpStatus: res.status, detail }
}

/** Poll until the session reaches a terminal state we can act on. */
/**
 * Poll until the session is pairable or the deadline passes.
 *
 * Bounded by wall clock, not by attempt count: an attempt count looks like a
 * budget but is not one, because each status read can itself hang for its own
 * timeout. Twenty-five attempts at 15s a read is seven minutes, and nothing
 * caps it server-side — `maxDuration` is a Vercel setting and this app is
 * self-hosted, so a runaway poll just keeps the browser spinning forever.
 */
async function pollForPairable(deadline: number): Promise<WahaSessionStatus | null> {
  let last: WahaSessionStatus | null = null
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2000))
    const status = await getSessionStatus(POLL_READ_TIMEOUT_MS)
    if (!status) continue
    last = status
    if (status.status === 'SCAN_QR_CODE' || status.status === 'WORKING') return status
  }
  return last ?? getSessionStatus(POLL_READ_TIMEOUT_MS)
}

export interface RestartOutcome {
  status: WahaSessionStatus | null
  /** Every WAHA call made, in order — the record that ends the guessing. */
  steps: SessionStep[]
}

export async function restartSession(): Promise<RestartOutcome> {
  const deadline = Date.now() + RECONNECT_BUDGET_MS
  const steps: SessionStep[] = []
  const current = await getSessionStatus(POLL_READ_TIMEOUT_MS)
  // Already paired, or a pairing window is already open — leave it alone.
  if (current?.status === 'WORKING' || current?.status === 'SCAN_QR_CODE') return { status: current, steps }

  // A NOWEB session can wedge in STARTING: Baileys retries credentials that are
  // no longer valid, never emits a QR, and refuses `logout` the whole time, so
  // neither waiting nor logging out gets us out. The way through is the full
  // lifecycle — stop it (allowed from any state), clear the dead credentials
  // while it is stopped, then start it clean. Each step is best-effort because
  // the state we are recovering from is by definition inconsistent.
  steps.push(await sessionAction('stop'))
  steps.push(await sessionAction('logout'))
  steps.push(await sessionAction('start'))

  const status = await pollForPairable(deadline)
  return { status, steps }
}

/**
 * Request a phone-number pairing code — the alternative to scanning a QR.
 * Only valid while the session is in SCAN_QR_CODE.
 */
export async function requestPairingCode(phoneNumber: string): Promise<string | null> {
  const res = await wahaFetch(`/api/${WAHA_SESSION}/auth/request-code`, {
    method: 'POST',
    body: JSON.stringify({ phoneNumber: phoneNumber.replace(/[^0-9]/g, '') }),
  })
  if (!res.ok) return null
  const data: any = await res.json().catch(() => null)
  return data?.code ?? null
}

export interface WahaMediaBytes {
  buffer: Buffer
  mimeType: string
  filename: string
}

export async function downloadWahaMedia(input: {
  messageId: string
  mediaUrl?: string
  mimetype?: string
  filename?: string
}): Promise<WahaMediaBytes | null> {
  if (!WAHA_URL || !WAHA_API_KEY) return null

  // WAHA's own media.url in webhook payloads is self-referential (e.g.
  // "http://localhost:3000/api/files/default/<id>.jpg") — that host is WAHA's own
  // container, unreachable from here. The path itself (/api/files/{session}/{id}.ext,
  // WAHA's real local-storage serving route) is correct, so rewrite just the origin
  // to the actual configured WAHA_URL instead of guessing at other endpoints (WAHA
  // has no /messages/{id}/download route — confirmed 404 on this WAHA version).
  const attempts: string[] = []
  if (input.mediaUrl) {
    try {
      const u = new URL(input.mediaUrl)
      const rewritten = new URL(u.pathname + u.search, WAHA_URL).toString()
      attempts.push(rewritten)
    } catch {
      attempts.push(input.mediaUrl)
    }
  }

  for (const url of attempts) {
    try {
      const res = await fetch(url, {
        headers: { 'X-Api-Key': WAHA_API_KEY, Accept: 'application/octet-stream, application/json;q=0.5' },
        cache: 'no-store',
      })
      if (!res.ok) continue
      const contentType = res.headers.get('content-type') || ''
      if (contentType.includes('application/json')) {
        const data: any = await res.json().catch(() => null)
        const b64 = data?.data ?? data?.base64 ?? data?.body
        if (typeof b64 === 'string' && b64.length > 0) {
          return {
            buffer: Buffer.from(b64, 'base64'),
            mimeType: data?.mimetype ?? input.mimetype ?? 'application/octet-stream',
            filename: data?.filename ?? input.filename ?? `waha-${input.messageId}`,
          }
        }
        continue
      }
      const arr = await res.arrayBuffer()
      const buffer = Buffer.from(arr)
      if (buffer.length === 0) continue
      return {
        buffer,
        mimeType: input.mimetype ?? contentType.split(';')[0].trim() ?? 'application/octet-stream',
        filename: input.filename ?? `waha-${input.messageId}`,
      }
    } catch (err) {
      console.warn('[waha] downloadWahaMedia attempt failed', url, err)
    }
  }
  return null
}

export function verifyWebhookSignature(rawBody: string, signature: string | null): boolean {
  if (!WAHA_WEBHOOK_SECRET) return true
  if (!signature) return false
  const hmac = createHmac('sha512', WAHA_WEBHOOK_SECRET).update(rawBody).digest('hex')
  const sigBuf = Buffer.from(signature)
  const expBuf = Buffer.from(hmac)
  if (sigBuf.length !== expBuf.length) return false
  return timingSafeEqual(sigBuf, expBuf)
}
