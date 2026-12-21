import { AttribrStorage } from './storage';
import { AttribrLogger } from './logger';

/**
 * Opt-in durable retry queue (audit finding A12).
 *
 * Only constructed when the integrator injects a `storage` adapter. Without
 * one, the client keeps its original behaviour: one direct request, result
 * returned to the caller, nothing persisted.
 *
 * Persisted data: the request path + JSON body (app_id, the SHA-256
 * device_hash and event fields). The API key and Supabase anon key are NEVER
 * persisted — they are read from live config at dispatch time.
 */

export type QueueKind = 'launch' | 'event' | 'revenue' | 'attribute' | 'delete';

/** Only these endpoints may ever be replayed from storage (tamper guard). */
export const ALLOWED_QUEUE_PATHS: Record<QueueKind, string> = {
  launch: 'attribr-track',
  event: 'attribr-track',
  revenue: 'attribr-revenue',
  attribute: 'attribr-attribute',
  delete: 'attribr-delete-user-data',
};

export interface QueueOptions {
  /** Max pending requests (excluding a pending erasure request). Oldest evicted first. Default 100. */
  maxItems?: number;
  /** Max age of a pending request before it is discarded. Default 7 days. */
  maxAgeMs?: number;
  /**
   * Max delivery attempts that reached the server and got a retryable HTTP
   * failure (5xx/408/429). Failures with no HTTP response (offline) do NOT
   * consume this budget — they are bounded by `maxAgeMs`. Default 8.
   */
  maxAttempts?: number;
  /** First retry delay; doubles per failure with jitter. Default 2000 ms. */
  baseDelayMs?: number;
  /** Backoff ceiling. Default 15 minutes. */
  maxDelayMs?: number;
  /**
   * Also persist/retry `trackEvent()` calls. OFF by default: `attribr-track`
   * has no idempotency key for custom events, so a retry after a lost
   * acknowledgement can create a duplicate row. See README.
   */
  retryCustomEvents?: boolean;
  /** Storage key. Default `attribr:rn:queue:v1`. */
  storageKey?: string;
  /** Drain when the app returns to the foreground (needs react-native's AppState). Default true. */
  flushOnForeground?: boolean;
  /** Clock seam for tests. */
  now?: () => number;
  /** Randomness seam for tests (jitter + fallback id). */
  random?: () => number;
}

export interface QueuedRequest {
  /** Stable retry identity, generated once at enqueue and never changed. */
  id: string;
  kind: QueueKind;
  path: string;
  body: Record<string, unknown>;
  withAuth: boolean;
  createdAt: number;
  /** Retryable HTTP failures so far (budgeted). */
  attempts: number;
  /** All failures incl. offline (drives backoff only). */
  failures: number;
  nextAttemptAt: number;
  dedupeKey?: string;
}

export interface QueueStats {
  pending: number;
  dropped: { evicted: number; expired: number; exhausted: number; permanent: number };
}

const DEFAULTS = {
  maxItems: 100,
  maxAgeMs: 7 * 24 * 60 * 60 * 1000,
  maxAttempts: 8,
  baseDelayMs: 2000,
  maxDelayMs: 15 * 60 * 1000,
  storageKey: 'attribr:rn:queue:v1',
};

const KINDS = Object.keys(ALLOWED_QUEUE_PATHS) as QueueKind[];

export function newEventId(random: () => number = Math.random): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  let out = '';
  for (let i = 0; i < 32; i++) out += Math.floor(random() * 16).toString(16);
  return out;
}

function isValidEntry(e: unknown): e is QueuedRequest {
  if (!e || typeof e !== 'object') return false;
  const r = e as Record<string, unknown>;
  return (
    typeof r.id === 'string' &&
    r.id.length > 0 &&
    typeof r.kind === 'string' &&
    (KINDS as string[]).includes(r.kind) &&
    r.path === ALLOWED_QUEUE_PATHS[r.kind as QueueKind] &&
    !!r.body &&
    typeof r.body === 'object' &&
    !Array.isArray(r.body) &&
    typeof r.withAuth === 'boolean' &&
    typeof r.createdAt === 'number' &&
    typeof r.attempts === 'number' &&
    typeof r.failures === 'number' &&
    typeof r.nextAttemptAt === 'number'
  );
}

export class DurableQueue {
  readonly options: Required<Pick<QueueOptions, 'maxItems' | 'maxAgeMs' | 'maxAttempts' | 'baseDelayMs' | 'maxDelayMs'>> & {
    storageKey: string;
    retryCustomEvents: boolean;
    flushOnForeground: boolean;
  };
  readonly now: () => number;
  private readonly random: () => number;
  private items: QueuedRequest[] = [];
  private chain: Promise<void> = Promise.resolve();
  private stats: QueueStats['dropped'] = { evicted: 0, expired: 0, exhausted: 0, permanent: 0 };
  /** Resolves once persisted entries are loaded. Never rejects. */
  readonly ready: Promise<void>;

  constructor(
    private readonly storage: AttribrStorage,
    opts: QueueOptions,
    private readonly log: AttribrLogger,
  ) {
    this.now = opts.now ?? Date.now;
    this.random = opts.random ?? Math.random;
    this.options = {
      maxItems: Math.max(1, opts.maxItems ?? DEFAULTS.maxItems),
      maxAgeMs: opts.maxAgeMs ?? DEFAULTS.maxAgeMs,
      maxAttempts: Math.max(1, opts.maxAttempts ?? DEFAULTS.maxAttempts),
      baseDelayMs: opts.baseDelayMs ?? DEFAULTS.baseDelayMs,
      maxDelayMs: opts.maxDelayMs ?? DEFAULTS.maxDelayMs,
      storageKey: opts.storageKey ?? DEFAULTS.storageKey,
      retryCustomEvents: opts.retryCustomEvents ?? false,
      flushOnForeground: opts.flushOnForeground ?? true,
    };
    this.ready = this.hydrate();
  }

  private async hydrate(): Promise<void> {
    try {
      const raw = await this.storage.getItem(this.options.storageKey);
      if (!raw) return;
      const parsed = JSON.parse(raw) as { v?: number; items?: unknown[] };
      if (parsed?.v !== 1 || !Array.isArray(parsed.items)) {
        this.log.warn('queue: unrecognised persisted format — discarded');
        return;
      }
      const loaded = parsed.items.filter(isValidEntry);
      // Items enqueued in this process before hydrate finished (not possible
      // today: enqueue awaits `ready`) would be kept; merge defensively.
      this.items = [...loaded, ...this.items.filter((m) => !loaded.some((l) => l.id === m.id))];
      this.items.sort((a, b) => a.createdAt - b.createdAt);
      if (loaded.length !== parsed.items.length) {
        this.log.warn(`queue: discarded ${parsed.items.length - loaded.length} invalid persisted item(s)`);
      }
      // Fresh process: in-process backoff does not carry over (failure counts do).
      const t = this.now();
      for (const i of this.items) i.nextAttemptAt = Math.min(i.nextAttemptAt, t);
      this.pruneExpired();
      this.log.debug(`queue: recovered ${this.items.length} pending item(s)`);
    } catch (err) {
      this.log.error(`queue: could not read storage — ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private persist(): Promise<void> {
    // Serialised: each write snapshots state when it runs, so the last write
    // always reflects the latest in-memory queue and writes never interleave.
    this.chain = this.chain.then(async () => {
      try {
        if (this.items.length === 0) {
          await this.storage.removeItem(this.options.storageKey);
        } else {
          await this.storage.setItem(this.options.storageKey, JSON.stringify({ v: 1, items: this.items }));
        }
      } catch (err) {
        this.log.error(`queue: could not persist — ${err instanceof Error ? err.message : String(err)}`);
      }
    });
    return this.chain;
  }

  /** Awaits all pending writes (tests / shutdown). */
  async idle(): Promise<void> {
    await this.ready;
    await this.chain;
  }

  list(): QueuedRequest[] {
    return [...this.items];
  }

  get(id: string): QueuedRequest | undefined {
    return this.items.find((i) => i.id === id);
  }

  getStats(): QueueStats {
    return { pending: this.items.length, dropped: { ...this.stats } };
  }

  private pendingCount(): number {
    return this.items.filter((i) => i.kind !== 'delete').length;
  }

  /**
   * Write-ahead enqueue. `allowed` is evaluated synchronously after hydrate,
   * immediately before mutating, so a consent withdrawal that lands while the
   * caller was awaiting identity resolution can never leave a persisted item.
   */
  async enqueue(
    entry: { kind: QueueKind; body: Record<string, unknown>; withAuth: boolean; dedupeKey?: string },
    allowed: () => boolean,
  ): Promise<{ entry: QueuedRequest; duplicate: boolean } | null> {
    await this.ready;
    if (!allowed()) return null;
    if (entry.dedupeKey) {
      const existing = this.items.find((i) => i.dedupeKey === entry.dedupeKey);
      if (existing) return { entry: existing, duplicate: true };
    }
    const now = this.now();
    this.pruneExpired();
    if (entry.kind !== 'delete') {
      while (this.pendingCount() >= this.options.maxItems) {
        const idx = this.items.findIndex((i) => i.kind !== 'delete');
        this.items.splice(idx, 1);
        this.stats.evicted++;
        this.log.warn('queue: full — evicted oldest pending item');
      }
    }
    const q: QueuedRequest = {
      id: newEventId(this.random),
      kind: entry.kind,
      path: ALLOWED_QUEUE_PATHS[entry.kind],
      // JSON round-trip: what is sent now is byte-identical to what is
      // replayed after a restart.
      body: JSON.parse(JSON.stringify(entry.body)) as Record<string, unknown>,
      withAuth: entry.withAuth,
      createdAt: now,
      attempts: 0,
      failures: 0,
      nextAttemptAt: now,
      dedupeKey: entry.dedupeKey,
    };
    this.items.push(q);
    await this.persist();
    return { entry: q, duplicate: false };
  }

  /** Acknowledged (or permanently rejected) — remove. Returns false if it was already gone. */
  async remove(id: string, reason?: 'permanent'): Promise<boolean> {
    const idx = this.items.findIndex((i) => i.id === id);
    if (idx < 0) return false;
    this.items.splice(idx, 1);
    if (reason === 'permanent') this.stats.permanent++;
    await this.persist();
    return true;
  }

  /**
   * Record a retryable failure. `reachedServer` = got an HTTP response
   * (budgeted); false = no response (offline, unbudgeted). Returns whether
   * the item is still queued. No-op if it was purged meanwhile.
   */
  async markFailure(id: string, reachedServer: boolean): Promise<boolean> {
    const item = this.items.find((i) => i.id === id);
    if (!item) return false;
    item.failures += 1;
    if (reachedServer) item.attempts += 1;
    if (item.kind !== 'delete' && item.attempts >= this.options.maxAttempts) {
      this.items = this.items.filter((i) => i.id !== id);
      this.stats.exhausted++;
      this.log.warn('queue: dropped item after max attempts');
      await this.persist();
      return false;
    }
    const exp = Math.min(this.options.maxDelayMs, this.options.baseDelayMs * 2 ** (item.failures - 1));
    item.nextAttemptAt = this.now() + Math.round(exp * (0.5 + this.random() * 0.5));
    await this.persist();
    return true;
  }

  /** Drop expired items (never a pending erasure request). */
  pruneExpired(): number {
    const cutoff = this.now() - this.options.maxAgeMs;
    const before = this.items.length;
    this.items = this.items.filter((i) => i.kind === 'delete' || i.createdAt >= cutoff);
    const n = before - this.items.length;
    this.stats.expired += n;
    return n;
  }

  /** Consent withdrawn / erasure requested: remove tracking items. A pending erasure request survives. */
  async purge(): Promise<number> {
    await this.ready;
    const before = this.items.length;
    this.items = this.items.filter((i) => i.kind === 'delete');
    const n = before - this.items.length;
    await this.persist();
    return n;
  }

  /** Earliest nextAttemptAt among pending items, or null. */
  nextWakeAt(): number | null {
    if (this.items.length === 0) return null;
    return Math.min(...this.items.map((i) => i.nextAttemptAt));
  }
}
