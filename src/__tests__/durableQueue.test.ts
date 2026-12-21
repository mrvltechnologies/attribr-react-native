/**
 * A12 — opt-in durable delivery. Process death is simulated by building a
 * brand-new module instance (jest.resetModules) over the SAME storage object.
 * Synthetic data only.
 */

const HASH = 'b'.repeat(64);
const API_KEY = 'attr_live_fixture0000000000000000000000000000';
const ANON = 'anon-fixture-key';

class MemoryStorage {
  data = new Map<string, string>();
  writes = 0;
  failWrites = false;
  async getItem(k: string) {
    return this.data.has(k) ? (this.data.get(k) as string) : null;
  }
  async setItem(k: string, v: string) {
    if (this.failWrites) throw new Error('disk full');
    this.writes++;
    this.data.set(k, v);
  }
  async removeItem(k: string) {
    this.data.delete(k);
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  persisted(): { items: Array<Record<string, any>> } | null {
    const raw = [...this.data.values()][0];
    return raw ? JSON.parse(raw) : null;
  }
}

type Client = typeof import('../client');
type FetchMock = jest.Mock;

const ok = (status = 200, body: unknown = { ok: true }) => ({ ok: status < 400, status, json: async () => body });
const offline = () => Promise.reject(new Error('Network request failed'));

function freshClient(): Client {
  jest.resetModules();
  return require('../client') as Client;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function setFetch(impl: (...a: any[]) => any): FetchMock {
  const f = jest.fn(impl);
  (global as unknown as { fetch: FetchMock }).fetch = f;
  return f;
}

const bodyOf = (f: FetchMock, i: number) => JSON.parse(f.mock.calls[i][1].body as string);
const urlOf = (f: FetchMock, i: number) => f.mock.calls[i][0] as string;

function init(client: Client, storage: MemoryStorage | undefined, queue: Record<string, unknown> = {}) {
  client.initialize({
    apiKey: API_KEY,
    appId: 'com.fixture.app',
    supabaseAnonKey: ANON,
    getDeviceHash: async () => HASH,
    storage,
    queue: { ...queue },
  });
}

async function settleMicrotasks() {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

describe('A12 durable delivery (opt-in)', () => {
  let storage: MemoryStorage;
  let client: Client;
  let clock: number;
  const now = () => clock;

  beforeEach(() => {
    storage = new MemoryStorage();
    clock = 1_700_000_000_000;
    client = freshClient();
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => {
    client.resetForTesting();
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  describe('default behaviour without storage stays best-effort', () => {
    it('a failed send returns the error, is not queued and persists nothing', async () => {
      setFetch(offline);
      init(client, undefined);
      client.setConsent('granted');
      const r = await client.trackLaunch();
      expect(r).toEqual({ ok: false, error: 'Network request failed' });
      expect(r.queued).toBeUndefined();
      expect(await client.getQueueStats()).toBeNull();
      expect(await client.flushQueue()).toEqual({ sent: 0, remaining: 0 });
    });
  });

  describe('process death before acknowledgement', () => {
    it('persists write-ahead, then a rebuilt client resends the identical request and clears storage', async () => {
      // Request is on the wire and never answers: the process dies here.
      const first = setFetch(() => new Promise(() => undefined));
      init(client, storage, { now });
      client.setConsent('granted');
      void client.trackRevenue({ transactionId: 'tx-1', amount: 4.99, currency: 'GBP' });
      await settleMicrotasks();
      expect(first).toHaveBeenCalledTimes(1);
      const persisted = storage.persisted();
      expect(persisted?.items).toHaveLength(1);
      const sentBody = bodyOf(first, 0);
      expect(persisted?.items[0].body).toEqual(sentBody);

      // "Relaunch": new module instance, same storage.
      client.resetForTesting();
      const relaunched = freshClient();
      const second = setFetch(async () => ok(200, { ok: true, duplicate: true }));
      init(relaunched, storage, { now });
      relaunched.setConsent('granted');
      const flushed = await relaunched.flushQueue();
      expect(flushed).toEqual({ sent: 1, remaining: 0 });
      expect(second).toHaveBeenCalledTimes(1);
      expect(urlOf(second, 0)).toMatch(/\/attribr-revenue$/);
      expect(bodyOf(second, 0)).toEqual(sentBody);
      expect(second.mock.calls[0][1].headers.Authorization).toBe(`Bearer ${ANON}`);
      expect(storage.data.size).toBe(0);
      relaunched.resetForTesting();
    });

    it('recovered items wait for consent (initialize alone sends nothing)', async () => {
      setFetch(offline);
      init(client, storage, { now });
      client.setConsent('granted');
      await client.trackLaunch();
      client.resetForTesting();

      const relaunched = freshClient();
      const f = setFetch(async () => ok());
      init(relaunched, storage, { now });
      await relaunched.getQueueStats();
      await settleMicrotasks();
      expect(f).not.toHaveBeenCalled();
      relaunched.setConsent('granted'); // consent grant triggers the drain
      await settleMicrotasks();
      await relaunched.getQueueStats();
      await new Promise((r) => setImmediate(r));
      expect(f).toHaveBeenCalledTimes(1);
      relaunched.resetForTesting();
    });
  });

  describe('lost / duplicate / delayed responses', () => {
    it('ack lost (network error after server processed): retained, retried, server duplicate=true clears it', async () => {
      const f = setFetch(offline);
      init(client, storage, { now });
      client.setConsent('granted');
      const r1 = await client.trackRevenue({ transactionId: 'tx-9', amount: 1, currency: 'GBP' });
      expect(r1).toMatchObject({ ok: false, queued: true });
      f.mockImplementation(async () => ok(200, { ok: true, duplicate: true }));
      const flushed = await client.flushQueue();
      expect(flushed).toEqual({ sent: 1, remaining: 0 });
      expect(storage.data.size).toBe(0);
    });

    it('the same transaction reported twice while pending is one queue entry', async () => {
      setFetch(offline);
      init(client, storage, { now });
      client.setConsent('granted');
      const a = await client.trackRevenue({ transactionId: 'tx-dup', amount: 1, currency: 'GBP' });
      const b = await client.trackRevenue({ transactionId: 'tx-dup', amount: 1, currency: 'GBP' });
      expect(b).toMatchObject({ queued: true, reason: 'duplicate_pending', eventId: a.eventId });
      await new Promise((r) => setImmediate(r));
      expect((await client.getQueueStats())?.pending).toBe(1);
    });

    it('a slow first attempt is never double-sent by a concurrent flush', async () => {
      let release: (v: unknown) => void = () => undefined;
      const f = setFetch(() => new Promise((res) => (release = res)));
      init(client, storage, { now });
      client.setConsent('granted');
      const p = client.trackLaunch();
      await settleMicrotasks();
      const concurrent = await client.flushQueue();
      expect(concurrent.sent).toBe(0);
      expect(f).toHaveBeenCalledTimes(1);
      release(ok());
      expect(await p).toMatchObject({ ok: true });
      expect(f).toHaveBeenCalledTimes(1);
      expect(storage.data.size).toBe(0);
    });

    it('a late failure for an item purged by consent withdrawal does not resurrect it', async () => {
      let fail: (e: Error) => void = () => undefined;
      setFetch(() => new Promise((_res, rej) => (fail = rej)));
      init(client, storage, { now });
      client.setConsent('granted');
      const p = client.trackLaunch();
      await settleMicrotasks();
      client.setConsent('revoked');
      await settleMicrotasks();
      fail(new Error('Network request failed'));
      const r = await p;
      expect(r.queued).toBe(false);
      await (await Promise.resolve(client.getQueueStats()));
      expect(storage.data.size).toBe(0);
    });
  });

  describe('stable retry identity', () => {
    it('eventId and the exact request bytes are identical on every attempt and across restart', async () => {
      const f = setFetch(offline);
      init(client, storage, { now });
      client.setConsent('granted');
      const r1 = await client.trackLaunch({ appVersion: '1.2.3' });
      await client.flushQueue();
      const rawBodies = f.mock.calls.map((c) => c[1].body as string);
      expect(rawBodies).toHaveLength(2);
      const id = r1.eventId as string;
      expect(id).toBeTruthy();
      expect(storage.persisted()?.items[0].id).toBe(id);
      client.resetForTesting();

      const relaunched = freshClient();
      const f2 = setFetch(offline);
      init(relaunched, storage, { now });
      relaunched.setConsent('granted');
      await relaunched.flushQueue();
      expect(storage.persisted()?.items[0].id).toBe(id);
      expect(rawBodies[1]).toBe(rawBodies[0]);
      expect(f2.mock.calls[0][1].body).toBe(rawBodies[0]);
      relaunched.resetForTesting();
    });

    it('does not invent a server field: no event id leaks into the request body or headers', async () => {
      const f = setFetch(async () => ok());
      init(client, storage, { now });
      client.setConsent('granted');
      const r = await client.trackLaunch();
      expect(f.mock.calls[0][1].body).not.toContain(r.eventId);
      expect(Object.keys(f.mock.calls[0][1].headers).sort()).toEqual(['Content-Type', 'X-Attribr-Key']);
    });
  });

  describe('offline → online drain', () => {
    it('stops at the first network failure, then drains in creation order', async () => {
      const f = setFetch(offline);
      init(client, storage, { now });
      client.setConsent('granted');
      for (const t of ['t1', 't2', 't3']) {
        clock += 10;
        await client.trackRevenue({ transactionId: t, amount: 1, currency: 'GBP' });
      }
      f.mockClear();
      const stillOffline = await client.flushQueue();
      expect(f).toHaveBeenCalledTimes(1); // did not hammer the rest
      expect(stillOffline).toEqual({ sent: 0, remaining: 3 });

      f.mockClear();
      f.mockImplementation(async () => ok());
      const online = await client.flushQueue();
      expect(online).toEqual({ sent: 3, remaining: 0 });
      expect([0, 1, 2].map((i) => bodyOf(f, i).transaction_id)).toEqual(['t1', 't2', 't3']);
    });

    it('automatic drains respect backoff; flushQueue() ignores it', async () => {
      const f = setFetch(offline);
      init(client, storage, { now, flushOnForeground: false, baseDelayMs: 60_000, random: () => 1 });
      client.setConsent('granted');
      await client.trackRevenue({ transactionId: 'b1', amount: 1, currency: 'GBP' });
      f.mockClear();
      f.mockImplementation(async () => ok());
      client.setConsent('granted'); // automatic trigger, still inside backoff window
      await settleMicrotasks();
      await new Promise((r) => setImmediate(r));
      expect(f).not.toHaveBeenCalled();
      clock += 61_000;
      client.setConsent('granted');
      await new Promise((r) => setImmediate(r));
      expect(f).toHaveBeenCalledTimes(1);
    });

    it('retries automatically from an in-process timer once the backoff elapses', async () => {
      jest.useFakeTimers({ now: clock });
      const f = setFetch(offline);
      init(client, storage, { baseDelayMs: 5_000, random: () => 1, flushOnForeground: false });
      client.setConsent('granted');
      await client.trackRevenue({ transactionId: 'timer', amount: 1, currency: 'GBP' });
      expect(f).toHaveBeenCalledTimes(1);
      f.mockImplementation(async () => ok());
      await jest.advanceTimersByTimeAsync(5_100);
      expect(f).toHaveBeenCalledTimes(2);
      expect(storage.data.size).toBe(0);
    });
  });

  describe('bounded queue', () => {
    it('evicts oldest beyond maxItems and counts it', async () => {
      setFetch(offline);
      init(client, storage, { now, maxItems: 3 });
      client.setConsent('granted');
      for (const t of ['e1', 'e2', 'e3', 'e4', 'e5']) {
        clock += 10;
        await client.trackRevenue({ transactionId: t, amount: 1, currency: 'GBP' });
      }
      const ids = storage.persisted()!.items.map((i) => i.body.transaction_id);
      expect(ids).toEqual(['e3', 'e4', 'e5']);
      expect((await client.getQueueStats())?.dropped.evicted).toBe(2);
    });

    it('discards items older than maxAgeMs', async () => {
      setFetch(offline);
      init(client, storage, { now, maxAgeMs: 1000 });
      client.setConsent('granted');
      await client.trackRevenue({ transactionId: 'old', amount: 1, currency: 'GBP' });
      clock += 5000;
      const f = setFetch(async () => ok());
      const r = await client.flushQueue();
      expect(r).toEqual({ sent: 0, remaining: 0 });
      expect(f).not.toHaveBeenCalled();
      expect((await client.getQueueStats())?.dropped.expired).toBe(1);
    });

    it('drops after maxAttempts server-side 5xx failures but NOT after offline failures', async () => {
      const f = setFetch(offline);
      init(client, storage, { now, maxAttempts: 3 });
      client.setConsent('granted');
      await client.trackRevenue({ transactionId: 'off', amount: 1, currency: 'GBP' });
      for (let i = 0; i < 6; i++) await client.flushQueue();
      expect(storage.persisted()?.items).toHaveLength(1); // offline never exhausts the budget

      f.mockImplementation(async () => ok(503));
      await client.flushQueue();
      await client.flushQueue();
      expect(storage.persisted()?.items).toHaveLength(1);
      await client.flushQueue();
      expect(storage.data.size).toBe(0);
      expect((await client.getQueueStats())?.dropped.exhausted).toBe(1);
    });

    it('drops permanent 4xx rejections immediately (no retry loop)', async () => {
      const f = setFetch(async () => ok(400));
      init(client, storage, { now });
      client.setConsent('granted');
      const r = await client.trackRevenue({ transactionId: 'bad', amount: 1, currency: 'GBP' });
      expect(r).toMatchObject({ ok: false, status: 400, eventId: expect.any(String) });
      expect(r.queued).toBeUndefined();
      expect(storage.data.size).toBe(0);
      expect(f).toHaveBeenCalledTimes(1);
    });
  });

  describe('consent', () => {
    it('never persists or sends while consent is absent', async () => {
      const f = setFetch(async () => ok());
      init(client, storage, { now });
      const r = await client.trackRevenue({ transactionId: 'nc', amount: 1, currency: 'GBP' });
      expect(r).toEqual({ ok: false, skipped: true, reason: 'consent_not_granted' });
      expect(f).not.toHaveBeenCalled();
      expect(storage.writes).toBe(0);
      expect(storage.data.size).toBe(0);
    });

    it('withdrawal purges persisted requests and nothing is sent afterwards', async () => {
      const f = setFetch(offline);
      init(client, storage, { now });
      client.setConsent('granted');
      await client.trackRevenue({ transactionId: 'w1', amount: 1, currency: 'GBP' });
      await client.trackLaunch();
      expect(storage.persisted()?.items).toHaveLength(2);
      client.setConsent('revoked');
      await settleMicrotasks();
      await new Promise((r) => setImmediate(r));
      expect(storage.data.size).toBe(0);
      f.mockClear();
      f.mockImplementation(async () => ok());
      client.setConsent('granted'); // regrant must NOT resurrect pre-withdrawal events
      await new Promise((r) => setImmediate(r));
      expect(await client.flushQueue()).toEqual({ sent: 0, remaining: 0 });
      expect(f).not.toHaveBeenCalled();
    });

    it('consent withdrawn while the device hash resolves persists nothing', async () => {
      const f = setFetch(async () => ok());
      let resolveHash: (h: string) => void = () => undefined;
      client.initialize({
        apiKey: API_KEY,
        appId: 'com.fixture.app',
        storage,
        getDeviceHash: () => new Promise<string>((r) => (resolveHash = r)),
      });
      client.setConsent('granted');
      const p = client.trackLaunch();
      await settleMicrotasks();
      client.setConsent('revoked');
      resolveHash(HASH);
      expect(await p).toMatchObject({ ok: false, skipped: true, reason: 'consent_not_granted' });
      expect(f).not.toHaveBeenCalled();
      expect(storage.data.size).toBe(0);
    });
  });

  describe('trackEvent retry policy', () => {
    it('custom events are NOT persisted by default (no server idempotency key)', async () => {
      const f = setFetch(offline);
      init(client, storage, { now });
      client.setConsent('granted');
      const r = await client.trackEvent({ name: 'signup' });
      expect(r).toEqual({ ok: false, error: 'Network request failed' });
      expect(storage.data.size).toBe(0);
      expect(f).toHaveBeenCalledTimes(1);
    });

    it('are persisted when retryCustomEvents is opted into', async () => {
      setFetch(offline);
      init(client, storage, { now, retryCustomEvents: true });
      client.setConsent('granted');
      const r = await client.trackEvent({ name: 'signup', value: 1 });
      expect(r).toMatchObject({ ok: false, queued: true });
      expect(storage.persisted()?.items[0]).toMatchObject({ kind: 'event', path: 'attribr-track' });
    });
  });

  describe('storage hygiene', () => {
    it('never persists the API key or anon key', async () => {
      setFetch(offline);
      init(client, storage, { now });
      client.setConsent('granted');
      await client.trackRevenue({ transactionId: 'k', amount: 1, currency: 'GBP' });
      const raw = [...storage.data.values()].join('');
      expect(raw).not.toContain(API_KEY);
      expect(raw).not.toContain(ANON);
    });

    it('discards corrupt or tampered persisted entries (unknown path, bad shape)', async () => {
      storage.data.set(
        'attribr:rn:queue:v1',
        JSON.stringify({
          v: 1,
          items: [
            { id: 'x', kind: 'launch', path: 'https://evil.example/steal', body: {}, withAuth: false, createdAt: clock, attempts: 0, failures: 0, nextAttemptAt: 0 },
            { id: 'y', kind: 'nope' },
            'garbage',
          ],
        }),
      );
      const f = setFetch(async () => ok());
      init(client, storage, { now });
      client.setConsent('granted');
      expect(await client.flushQueue()).toEqual({ sent: 0, remaining: 0 });
      expect(f).not.toHaveBeenCalled();
    });

    it('survives unreadable persisted JSON', async () => {
      storage.data.set('attribr:rn:queue:v1', '{not json');
      setFetch(async () => ok());
      init(client, storage, { now });
      client.setConsent('granted');
      expect(await client.trackLaunch()).toMatchObject({ ok: true });
    });

    it('a storage that throws degrades to best-effort and never throws to the caller', async () => {
      storage.failWrites = true;
      const f = setFetch(async () => ok());
      init(client, storage, { now });
      client.setConsent('granted');
      await expect(client.trackLaunch()).resolves.toMatchObject({ ok: true });
      expect(f).toHaveBeenCalledTimes(1);
    });
  });

  describe('foreground recovery', () => {
    it('drains when AppState becomes active, and unsubscribes on reset', async () => {
      let handler: (s: string) => void = () => undefined;
      const remove = jest.fn();
      jest.doMock('react-native', () => ({
        Platform: { OS: 'ios', Version: '18.0' },
        AppState: {
          addEventListener: (_t: string, cb: (s: string) => void) => {
            handler = cb;
            return { remove };
          },
        },
      }));
      const c = freshClient();
      const f = setFetch(offline);
      init(c, storage, { now, baseDelayMs: 1 });
      c.setConsent('granted');
      await c.trackLaunch();
      f.mockClear();
      f.mockImplementation(async () => ok());
      clock += 60_000;
      handler('background');
      await new Promise((r) => setImmediate(r));
      expect(f).not.toHaveBeenCalled();
      handler('active');
      await new Promise((r) => setImmediate(r));
      expect(f).toHaveBeenCalledTimes(1);
      c.resetForTesting();
      expect(remove).toHaveBeenCalled();
      jest.dontMock('react-native');
    });
  });

  describe('deleteAllData (erasure)', () => {
    it('posts to attribr-delete-user-data without consent and purges queued tracking requests', async () => {
      const f = setFetch(offline);
      init(client, storage, { now });
      client.setConsent('granted');
      await client.trackRevenue({ transactionId: 'pre', amount: 1, currency: 'GBP' });
      client.setConsent('revoked');
      await settleMicrotasks();
      f.mockClear();
      f.mockImplementation(async () => ok(200, { deleted: true }));
      const r = await client.deleteAllData();
      expect(r).toMatchObject({ ok: true });
      expect(urlOf(f, 0)).toMatch(/\/attribr-delete-user-data$/);
      expect(bodyOf(f, 0)).toEqual({ app_id: 'com.fixture.app', device_hash: HASH });
      expect(f.mock.calls[0][1].headers['X-Attribr-Key']).toBe(API_KEY);
      expect(storage.data.size).toBe(0);
    });

    it('an undelivered erasure request survives consent withdrawal and restart, and is sent without consent', async () => {
      setFetch(offline);
      init(client, storage, { now });
      client.setConsent('granted');
      const r = await client.deleteAllData();
      expect(r).toMatchObject({ ok: false, queued: true });
      client.setConsent('revoked');
      await settleMicrotasks();
      expect(storage.persisted()?.items).toHaveLength(1);
      client.resetForTesting();

      const relaunched = freshClient();
      const f = setFetch(async () => ok(200, { deleted: true }));
      init(relaunched, storage, { now });
      // consent never granted this session
      await new Promise((res) => setImmediate(res));
      await relaunched.getQueueStats();
      await new Promise((res) => setImmediate(res));
      expect(f).toHaveBeenCalledTimes(1);
      expect(urlOf(f, 0)).toMatch(/attribr-delete-user-data$/);
      expect(storage.data.size).toBe(0);
      relaunched.resetForTesting();
    });

    it('the erasure request is exempt from eviction and expiry', async () => {
      setFetch(offline);
      init(client, storage, { now, maxItems: 1, maxAgeMs: 1000 });
      client.setConsent('granted');
      await client.deleteAllData();
      for (const t of ['a', 'b', 'c']) await client.trackRevenue({ transactionId: t, amount: 1, currency: 'GBP' });
      clock += 10_000;
      await client.flushQueue();
      expect(storage.persisted()?.items.map((i) => i.kind)).toEqual(['delete']);
    });

    it('works without storage (single attempt, caller retries) and skips safely before initialize()', async () => {
      const f = setFetch(async () => ok(200, { deleted: true }));
      expect(await client.deleteAllData()).toEqual({ ok: false, skipped: true, reason: 'not_initialized' });
      init(client, undefined);
      expect(await client.deleteAllData()).toMatchObject({ ok: true });
      expect(urlOf(f, 0)).toMatch(/attribr-delete-user-data$/);
    });

    it('treats the 24h server rate limit (429) as retryable and a 403 as permanent', async () => {
      const f = setFetch(async () => ok(429));
      init(client, storage, { now });
      expect(await client.deleteAllData()).toMatchObject({ ok: false, status: 429, queued: true });
      f.mockImplementation(async () => ok(403));
      await client.flushQueue();
      expect(storage.data.size).toBe(0);
    });
  });
});
