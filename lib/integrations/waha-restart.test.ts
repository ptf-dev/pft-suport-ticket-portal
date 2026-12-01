/**
 * Regression guard for reconnect: the Reconnect button reported
 * "Could not open a pairing window (WhatsApp reported STARTING)" because
 * restartSession POSTed /logout at a session that was still booting, WAHA
 * refused it, and the early return skipped the poll that would have succeeded.
 */

const ORIGINAL_ENV = { ...process.env }

function statusResponse(status: string) {
  return { ok: true, json: async () => ({ status }), text: async () => '' }
}

describe('restartSession', () => {
  let fetchMock: jest.Mock

  beforeEach(() => {
    jest.resetModules()
    jest.useFakeTimers()
    process.env.WAHA_URL = 'http://waha.test'
    process.env.WAHA_API_KEY = 'test-key'
    process.env.WAHA_SESSION = 'default'
    fetchMock = jest.fn()
    global.fetch = fetchMock as unknown as typeof fetch
  })

  afterEach(() => {
    jest.useRealTimers()
    process.env = { ...ORIGINAL_ENV }
  })

  /** Runs restartSession to completion while driving the 2s poll timers. */
  async function run(restartSession: () => Promise<unknown>) {
    const promise = restartSession()
    for (let i = 0; i < 20; i++) {
      await Promise.resolve()
      jest.advanceTimersByTime(2000)
      await Promise.resolve()
    }
    return promise
  }

  function logoutCalls() {
    return fetchMock.mock.calls.filter(([url]) => String(url).includes('/logout'))
  }

  it('does not log out a booting session, and waits for its QR', async () => {
    const { restartSession } = await import('./waha')
    fetchMock
      .mockResolvedValueOnce(statusResponse('STARTING'))
      .mockResolvedValue(statusResponse('SCAN_QR_CODE'))

    const result = await run(restartSession)

    expect(logoutCalls()).toHaveLength(0)
    expect(result).toEqual({ status: 'SCAN_QR_CODE' })
  })

  it('logs out a dead session before polling', async () => {
    const { restartSession } = await import('./waha')
    fetchMock
      .mockResolvedValueOnce(statusResponse('FAILED'))
      .mockResolvedValueOnce({ ok: true, json: async () => ({}), text: async () => '' })
      .mockResolvedValue(statusResponse('SCAN_QR_CODE'))

    const result = await run(restartSession)

    expect(logoutCalls()).toHaveLength(1)
    expect(result).toEqual({ status: 'SCAN_QR_CODE' })
  })

  it('keeps polling when logout is refused instead of reporting failure', async () => {
    const { restartSession } = await import('./waha')
    fetchMock
      .mockResolvedValueOnce(statusResponse('FAILED'))
      .mockResolvedValueOnce({ ok: false, status: 422, json: async () => ({}), text: async () => '' })
      .mockResolvedValue(statusResponse('SCAN_QR_CODE'))

    const result = await run(restartSession)

    // The old code returned null here, which surfaced as "Restart failed".
    expect(result).toEqual({ status: 'SCAN_QR_CODE' })
  })

  it('returns a already-open pairing window untouched', async () => {
    const { restartSession } = await import('./waha')
    fetchMock.mockResolvedValue(statusResponse('SCAN_QR_CODE'))

    const result = await restartSession()

    expect(logoutCalls()).toHaveLength(0)
    expect(result).toEqual({ status: 'SCAN_QR_CODE' })
  })

  it('returns a working session without touching it', async () => {
    const { restartSession } = await import('./waha')
    fetchMock.mockResolvedValue(statusResponse('WORKING'))

    const result = await restartSession()

    expect(logoutCalls()).toHaveLength(0)
    expect(result).toEqual({ status: 'WORKING' })
  })
})
