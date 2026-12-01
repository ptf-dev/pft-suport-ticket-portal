/**
 * Regression guard for reconnect.
 *
 * Two bugs shipped here. First, restartSession POSTed /logout at a session that
 * was still booting, WAHA refused it, and an early return skipped the poll.
 * Waiting instead turned out not to be enough: a NOWEB session can wedge in
 * STARTING indefinitely, retrying dead credentials and never emitting a QR,
 * while refusing logout the whole time. Only the full stop → logout → start
 * lifecycle breaks that, so these tests pin the ladder, not just the waiting.
 */

const ORIGINAL_ENV = { ...process.env }

function statusResponse(status: string) {
  return { ok: true, json: async () => ({ status }), text: async () => '' }
}
const OK = { ok: true, json: async () => ({}), text: async () => '' }

describe('restartSession', () => {
  let fetchMock: jest.Mock

  beforeEach(() => {
    jest.resetModules()
    jest.useFakeTimers({ doNotFake: ['performance'] })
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

  /**
   * Drive the poll to completion. `advanceTimersByTimeAsync` is required rather
   * than the sync variant: each iteration awaits a fetch, and the sync version
   * does not drain those microtasks between ticks. Fake timers also move
   * `Date.now()`, which is what ends the wall-clock budget — so this advances
   * past the 55s deadline.
   */
  async function run(restartSession: () => Promise<unknown>) {
    const promise = restartSession()
    for (let i = 0; i < 40; i++) {
      await jest.advanceTimersByTimeAsync(2000)
    }
    return promise
  }

  const called = (action: string) =>
    fetchMock.mock.calls.filter(([url]) => String(url).endsWith(`/${action}`))

  it('breaks a session wedged in STARTING with stop → logout → start', async () => {
    const { restartSession } = await import('./waha')
    fetchMock
      .mockResolvedValueOnce(statusResponse('STARTING')) // initial read
      .mockResolvedValueOnce(OK) // stop
      .mockResolvedValueOnce(OK) // logout
      .mockResolvedValueOnce(OK) // start
      .mockResolvedValue(statusResponse('SCAN_QR_CODE'))

    const result = await run(restartSession)

    expect(called('stop')).toHaveLength(1)
    expect(called('logout')).toHaveLength(1)
    expect(called('start')).toHaveLength(1)
    expect((result as any).status).toEqual({ status: 'SCAN_QR_CODE' })
  })

  it('runs the same ladder for a FAILED session', async () => {
    const { restartSession } = await import('./waha')
    fetchMock
      .mockResolvedValueOnce(statusResponse('FAILED'))
      .mockResolvedValueOnce(OK)
      .mockResolvedValueOnce(OK)
      .mockResolvedValueOnce(OK)
      .mockResolvedValue(statusResponse('SCAN_QR_CODE'))

    const result = await run(restartSession)

    expect(called('stop')).toHaveLength(1)
    expect(called('start')).toHaveLength(1)
    expect((result as any).status).toEqual({ status: 'SCAN_QR_CODE' })
  })

  it('keeps going when stop and logout are refused', async () => {
    const { restartSession } = await import('./waha')
    const refused = { ok: false, status: 422, json: async () => ({}), text: async () => '' }
    fetchMock
      .mockResolvedValueOnce(statusResponse('STARTING'))
      .mockResolvedValueOnce(refused) // stop refused
      .mockResolvedValueOnce(refused) // logout refused
      .mockResolvedValueOnce(OK) // start
      .mockResolvedValue(statusResponse('SCAN_QR_CODE'))

    const result = await run(restartSession)

    // Previously a refusal here returned null and surfaced as "Restart failed".
    expect((result as any).status).toEqual({ status: 'SCAN_QR_CODE' })
  })

  it('still polls when start itself is refused', async () => {
    const { restartSession } = await import('./waha')
    const refused = { ok: false, status: 422, json: async () => ({}), text: async () => '' }
    fetchMock
      .mockResolvedValueOnce(statusResponse('STARTING'))
      .mockResolvedValueOnce(OK)
      .mockResolvedValueOnce(OK)
      .mockResolvedValueOnce(refused) // start refused — already starting
      .mockResolvedValue(statusResponse('SCAN_QR_CODE'))

    const result = await run(restartSession)

    expect((result as any).status).toEqual({ status: 'SCAN_QR_CODE' })
  })

  it('reports the stuck state rather than hanging when no QR ever appears', async () => {
    const { restartSession } = await import('./waha')
    fetchMock
      .mockResolvedValueOnce(statusResponse('STARTING'))
      .mockResolvedValueOnce(OK)
      .mockResolvedValueOnce(OK)
      .mockResolvedValueOnce(OK)
      .mockResolvedValue(statusResponse('STARTING'))

    const result = await run(restartSession)

    expect((result as any).status).toEqual({ status: 'STARTING' })
  })

  it('leaves an already-open pairing window untouched', async () => {
    const { restartSession } = await import('./waha')
    fetchMock.mockResolvedValue(statusResponse('SCAN_QR_CODE'))

    const result = await restartSession()

    expect(called('stop')).toHaveLength(0)
    expect(called('logout')).toHaveLength(0)
    expect((result as any).status).toEqual({ status: 'SCAN_QR_CODE' })
  })

  it('leaves a working session untouched', async () => {
    const { restartSession } = await import('./waha')
    fetchMock.mockResolvedValue(statusResponse('WORKING'))

    const result = await restartSession()

    expect(called('stop')).toHaveLength(0)
    expect((result as any).status).toEqual({ status: 'WORKING' })
  })
})

describe('restartSession diagnostics', () => {
  let fetchMock: jest.Mock

  beforeEach(() => {
    jest.resetModules()
    jest.useFakeTimers({ doNotFake: ['performance'] })
    process.env.WAHA_URL = 'http://waha.test'
    process.env.WAHA_API_KEY = 'test-key'
    process.env.WAHA_SESSION = 'default'
    fetchMock = jest.fn()
    global.fetch = fetchMock as unknown as typeof fetch
  })

  afterEach(() => jest.useRealTimers())

  it('reports the HTTP status and body of a refused lifecycle call', async () => {
    const { restartSession } = await import('./waha')
    fetchMock
      .mockResolvedValueOnce({ ok: true, json: async () => ({ status: 'STARTING' }), text: async () => '' })
      .mockResolvedValueOnce({ ok: false, status: 422, text: async () => 'session is starting' })
      .mockResolvedValueOnce({ ok: true, json: async () => ({}), text: async () => '' })
      .mockResolvedValueOnce({ ok: true, json: async () => ({}), text: async () => '' })
      .mockResolvedValue({ ok: true, json: async () => ({ status: 'STARTING' }), text: async () => '' })

    const promise = restartSession()
    for (let i = 0; i < 40; i++) await jest.advanceTimersByTimeAsync(2000)
    const { steps } = (await promise) as { steps: { action: string; ok: boolean; httpStatus: number | null; detail: string | null }[] }

    expect(steps.map((s) => s.action)).toEqual(['stop', 'logout', 'start'])
    expect(steps[0]).toMatchObject({ ok: false, httpStatus: 422, detail: 'session is starting' })
    expect(steps[1].ok).toBe(true)
  })

  it('records a thrown call as no response rather than losing it', async () => {
    const { restartSession } = await import('./waha')
    fetchMock
      .mockResolvedValueOnce({ ok: true, json: async () => ({ status: 'FAILED' }), text: async () => '' })
      .mockRejectedValueOnce(new Error('ECONNREFUSED'))
      .mockResolvedValue({ ok: true, json: async () => ({ status: 'SCAN_QR_CODE' }), text: async () => '' })

    const promise = restartSession()
    for (let i = 0; i < 40; i++) await jest.advanceTimersByTimeAsync(2000)
    const { steps } = (await promise) as { steps: { action: string; httpStatus: number | null; detail: string | null }[] }

    expect(steps[0]).toMatchObject({ action: 'stop', httpStatus: null, detail: 'ECONNREFUSED' })
  })
})
