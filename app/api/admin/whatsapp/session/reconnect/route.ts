import { NextResponse } from 'next/server'
import { requireAdmin } from '@/lib/auth-helpers'
import {
  isWahaConfigured,
  restartSession,
  getSessionQr,
  requestPairingCode,
  getBotIdentity,
  getSessionDiagnostics,
} from '@/lib/integrations/waha'

export const dynamic = 'force-dynamic'
// Advisory only: this is a Vercel setting and the app is self-hosted, so it
// caps nothing here. restartSession enforces the real budget in code.
export const maxDuration = 90

/**
 * Kick off WhatsApp pairing: clear the dead session, wait for the QR window to
 * open, and return the QR (plus a pairing code when a phone number is given).
 *
 * When no QR appears, the response carries what each WAHA call actually
 * returned and the session's own status history, because a bare
 * "could not open a pairing window" is impossible to act on.
 *
 * Does NOT touch group→company mappings — those live in our database keyed by
 * groupJid and are unaffected by re-pairing the same number.
 */
export async function POST() {
  await requireAdmin()
  if (!isWahaConfigured()) {
    return NextResponse.json({ error: 'WAHA not configured' }, { status: 400 })
  }

  // Read the linked number before restarting — WAHA still reports `me` while the
  // session is FAILED, and it's what the pairing code has to be requested for.
  const identity = await getBotIdentity().catch(() => null)
  const phoneNumber = identity?.phone ?? ''

  const { status, steps } = await restartSession()

  if (status?.status === 'SCAN_QR_CODE') {
    const qr = await getSessionQr()
    const pairingCode = phoneNumber ? await requestPairingCode(phoneNumber).catch(() => null) : null
    return NextResponse.json({ status: status.status, qr, pairingCode, steps })
  }

  if (status?.status === 'WORKING') {
    return NextResponse.json({ status: status.status, qr: null, pairingCode: null, steps })
  }

  // No pairing window. Hand back everything needed to tell why.
  const diagnostics = await getSessionDiagnostics()
  return NextResponse.json({
    status: status?.status ?? null,
    qr: null,
    pairingCode: null,
    steps,
    diagnostics,
  })
}
