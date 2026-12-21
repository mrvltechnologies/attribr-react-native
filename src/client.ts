import {
  AttribrConfig,
  AttributeInstallInput,
  ConsentState,
  TrackEventInput,
  TrackLaunchOptions,
  TrackResult,
  TrackRevenueInput,
} from './types';
import { AttribrLogger } from './logger';
import { defaultDeviceHash, DeviceHashUnavailableError } from './deviceHash';
import { ALLOWED_QUEUE_PATHS as ALLOWED_PATHS, DurableQueue, QueueKind, QueueStats, QueuedRequest } from './queue';

/** Attribr's real, deployed Supabase project — same one every native SDK and REST client in this portfolio points at. */
const DEFAULT_BASE_URL = 'https://pblzmoxcwpqywuyubdim.supabase.co/functions/v1';

interface InternalState {
  config: AttribrConfig;
  consent: ConsentState;
  log: AttribrLogger;
  /** Present only when the integrator injected `storage` (opt-in durable delivery). */
  queue: DurableQueue | null;
  draining: Promise<FlushResult> | null;
  /** Entry ids with a request currently on the wire — a drain must not double-send them. */
  inFlight: Set<string>;
  retryTimer: ReturnType<typeof setTimeout> | null;
  removeForegroundListener: (() => void) | null;
}

export interface FlushResult {
  /** Requests acknowledged by the server during this flush. */
  sent: number;
  /** Requests still persisted afterwards. */
  remaining: number;
}

let _state: InternalState | null = null;

function tryRequireAppState(): {
  addEventListener?: (type: string, cb: (s: string) => void) => { remove?: () => void } | undefined;
} | null {
  try {
    return require('react-native').AppState ?? null;
  } catch {
    return null;
  }
}

function tryRequireReactNativePlatform(): { OS: string; Version: string | number } | null {
  try {
    return require('react-native').Platform;
  } catch {
    return null;
  }
}

function resolveAppId(config: AttribrConfig): string {
  if (config.appId) return config.appId;
  try {
    const Application = require('expo-application');
    if (Application.applicationId) return Application.applicationId as string;
  } catch {
    // fall through
  }
  throw new Error(
    'Attribr: appId is required — pass it to initialize() explicitly, or install ' +
      'expo-application so it can be resolved automatically.',
  );
}

async function resolveDeviceHash(config: AttribrConfig): Promise<string> {
  if (config.getDeviceHash) return config.getDeviceHash();
  return defaultDeviceHash();
}

function skip(reason: string): TrackResult {
  return { ok: false, skipped: true, reason };
}

/**
 * Resolves appId + device_hash together, with unified safe-skip error
 * handling — every tracking call needs both, and neither may ever throw
 * out of a public API function.
 */
async function resolveContext(
  state: InternalState,
  action: string,
): Promise<{ appId: string; deviceHash: string } | { skip: TrackResult }> {
  let appId: string;
  try {
    appId = resolveAppId(state.config);
  } catch (err) {
    state.log.error(String(err));
    return { skip: skip('missing_app_id') };
  }

  let deviceHash: string;
  try {
    deviceHash = await resolveDeviceHash(state.config);
  } catch (err) {
    const message = err instanceof DeviceHashUnavailableError ? err.message : String(err);
    state.log.error(`${action} skipped — ${message}`);
    return { skip: skip('device_hash_unavailable') };
  }

  return { appId, deviceHash };
}

async function post(
  state: InternalState,
  path: string,
  body: Record<string, unknown>,
  opts?: { withAuth?: boolean; requireConsent?: boolean },
): Promise<TrackResult> {
  // Enforce the *current* consent at the single transport dispatch boundary,
  // not merely at a public method's entry: resolving the device hash is async
  // and consent may be withdrawn (or the SDK reset) while it is pending.
  // Erasure requests are the one exception — they never require consent.
  if (opts?.requireConsent !== false && (_state !== state || state.consent !== 'granted')) {
    return skip('consent_not_granted');
  }
  const baseUrl = state.config.baseUrl ?? DEFAULT_BASE_URL;
  const headers: Record<string, string> = {
    'X-Attribr-Key': state.config.apiKey,
    'Content-Type': 'application/json',
  };
  if (opts?.withAuth) {
    headers['Authorization'] = `Bearer ${state.config.supabaseAnonKey}`;
  }

  try {
    const res = await fetch(`${baseUrl}/${path}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    const ok = res.ok;
    if (ok) {
      state.log.debug(`${path}: success (${res.status})`);
    } else {
      state.log.error(`${path}: HTTP ${res.status}`);
    }
    return { ok, status: res.status };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    state.log.error(`${path}: network error — ${message}`);
    return { ok: false, error: message };
  }
}

// ── Durable delivery (opt-in; only active when config.storage is injected) ──

/** Retryable = no HTTP response at all (offline/timeout) or 408/425/429/5xx. */
function isRetryable(res: TrackResult): boolean {
  if (res.ok || res.skipped) return false;
  if (res.status === undefined) return true;
  return res.status === 408 || res.status === 425 || res.status === 429 || res.status >= 500;
}

function isQueued(kind: QueueKind, state: InternalState): boolean {
  if (!state.queue) return false;
  if (kind === 'event') return state.queue.options.retryCustomEvents;
  return true;
}

function scheduleRetry(state: InternalState): void {
  const q = state.queue;
  if (!q) return;
  if (state.retryTimer) {
    clearTimeout(state.retryTimer);
    state.retryTimer = null;
  }
  const wake = q.nextWakeAt();
  if (wake === null || _state !== state) return;
  const delay = Math.max(1000, wake - q.now());
  const t = setTimeout(() => {
    state.retryTimer = null;
    void drain(state, false);
  }, delay);
  // Never keep a Node/test process alive for a retry timer.
  (t as unknown as { unref?: () => void }).unref?.();
  state.retryTimer = t;
}

/** Apply the outcome of one send attempt to the queue; returns the caller-facing result. */
async function settle(state: InternalState, entry: QueuedRequest, res: TrackResult): Promise<TrackResult> {
  const q = state.queue as DurableQueue;
  if (res.skipped) {
    // Not attempted (consent absent at dispatch). Nothing to record.
    return { ...res, queued: !!q.get(entry.id), eventId: entry.id };
  }
  if (res.ok) {
    await q.remove(entry.id);
    return { ...res, eventId: entry.id };
  }
  if (!isRetryable(res)) {
    await q.remove(entry.id, 'permanent');
    return { ...res, eventId: entry.id };
  }
  const stillQueued = await q.markFailure(entry.id, res.status !== undefined);
  scheduleRetry(state);
  return { ...res, queued: stillQueued, eventId: entry.id };
}

/** Send one persisted request and record the outcome; guarded so it is never on the wire twice. */
async function sendEntry(state: InternalState, e: QueuedRequest): Promise<TrackResult> {
  state.inFlight.add(e.id);
  try {
    const res = await post(state, e.path, e.body, { withAuth: e.withAuth, requireConsent: e.kind !== 'delete' });
    return await settle(state, e, res);
  } finally {
    state.inFlight.delete(e.id);
  }
}

async function drain(state: InternalState, ignoreBackoff: boolean): Promise<FlushResult> {
  if (state.draining) return state.draining;
  const q = state.queue;
  if (!q) return { sent: 0, remaining: 0 };
  const run = (async (): Promise<FlushResult> => {
    await q.ready;
    q.pruneExpired();
    let sent = 0;
    for (const e of q.list()) {
      if (_state !== state) break;
      if (!q.get(e.id)) continue; // purged or acknowledged meanwhile
      if (state.inFlight.has(e.id)) continue; // its own caller will settle it
      if (e.kind !== 'delete' && state.consent !== 'granted') continue;
      if (e.withAuth && !state.config.supabaseAnonKey) continue;
      if (!ignoreBackoff && e.nextAttemptAt > q.now()) continue;
      const out = await sendEntry(state, e);
      if (out.ok) sent++;
      // No HTTP response => the network is down; stop rather than burn the
      // rest of the queue, and keep delivery order for the next drain.
      if (!out.ok && !out.skipped && out.status === undefined) break;
    }
    await q.idle();
    scheduleRetry(state);
    return { sent, remaining: q.list().length };
  })();
  state.draining = run;
  try {
    return await run;
  } finally {
    state.draining = null;
  }
}

/**
 * Single entry point for every tracking request. Without `storage` this is
 * exactly the original direct `post()`. With `storage`, retryable kinds are
 * persisted BEFORE the network call (write-ahead) and removed only when the
 * server acknowledges, so process death between send and acknowledgement
 * leaves the request on disk for the next launch.
 */
async function dispatch(
  state: InternalState,
  kind: QueueKind,
  body: Record<string, unknown>,
  opts?: { withAuth?: boolean; dedupeKey?: string },
): Promise<TrackResult> {
  const path = ALLOWED_PATHS[kind];
  if (!isQueued(kind, state)) {
    return post(state, path, body, { withAuth: opts?.withAuth });
  }
  const q = state.queue as DurableQueue;
  const enq = await q.enqueue(
    { kind, body, withAuth: !!opts?.withAuth, dedupeKey: opts?.dedupeKey },
    () => _state === state && state.consent === 'granted',
  );
  if (!enq) return skip('consent_not_granted');
  if (enq.duplicate) {
    void drain(state, true);
    return { ok: false, queued: true, eventId: enq.entry.id, reason: 'duplicate_pending' };
  }
  return sendEntry(state, enq.entry);
}

/**
 * Initialise the SDK. Call once at app start, before any other Attribr call.
 * Subsequent calls are ignored (singleton) — matching the native SDKs.
 */
export function initialize(config: AttribrConfig): void {
  if (_state) return;
  // Set up state even with a missing/empty apiKey — isConfigured()/logging
  // still work, and every tracking call below checks for a real apiKey and
  // skips safely (rather than throwing) without one.
  const log = new AttribrLogger(config.debug ?? false);
  const state: InternalState = {
    config,
    consent: 'unknown',
    log,
    queue: config.storage ? new DurableQueue(config.storage, config.queue ?? {}, log) : null,
    draining: null,
    inFlight: new Set<string>(),
    retryTimer: null,
    removeForegroundListener: null,
  };
  _state = state;
  if (state.queue) {
    // Recovery after a restart: load persisted requests now. They are only
    // sent once consent is granted (setConsent) or on foreground / flushQueue();
    // a pending erasure request is sent regardless of consent.
    void drain(state, false);
    if (state.queue.options.flushOnForeground) {
      const AppState = tryRequireAppState();
      if (AppState?.addEventListener) {
        const sub = AppState.addEventListener('change', (next: string) => {
          if (next === 'active') void drain(state, false);
        });
        state.removeForegroundListener = () => sub?.remove?.();
      }
    }
  }
  state.log.debug('initialized');
}

export function isConfigured(): boolean {
  return _state !== null && !!_state.config.apiKey;
}

/** Test-only reset — not part of the conceptual public API surface for app code, but exported since this is a JS package with no access-control seam like `internal`. */
export function resetForTesting(): void {
  if (_state) {
    if (_state.retryTimer) clearTimeout(_state.retryTimer);
    _state.removeForegroundListener?.();
  }
  _state = null;
}

/** Inform the SDK of the user's GDPR consent decision. No network request happens before this is `.granted`. */
export function setConsent(state: ConsentState): void {
  if (!_state) {
    console.error('[Attribr] setConsent() called before initialize() — ignored');
    return;
  }
  const s = _state;
  s.consent = state;
  s.log.debug(`consent set to: ${state}`);
  if (s.queue) {
    if (state === 'revoked') {
      // Withdrawal: nothing tracked under the old consent may be sent later.
      // A pending erasure request is kept (and still deliverable).
      void s.queue.purge().then(() => drain(s, false));
    } else if (state === 'granted') {
      void drain(s, false);
    }
  }
}

function guard(action: string): { state: InternalState } | { skip: TrackResult } {
  if (!_state) {
    console.error(`[Attribr] ${action}() called before initialize() — ignored`);
    return { skip: skip('not_initialized') };
  }
  if (!_state.config.apiKey) {
    _state.log.warn(`${action}() skipped — no apiKey configured`);
    return { skip: skip('missing_api_key') };
  }
  if (_state.consent !== 'granted') {
    _state.log.debug(`${action}() skipped — consent not granted`);
    return { skip: skip('consent_not_granted') };
  }
  return { state: _state };
}

export async function trackLaunch(options?: TrackLaunchOptions): Promise<TrackResult> {
  const g = guard('trackLaunch');
  if ('skip' in g) return g.skip;
  const { state } = g;

  const ctx = await resolveContext(state, 'trackLaunch');
  if ('skip' in ctx) return ctx.skip;
  const { appId, deviceHash } = ctx;

  const platformModule = tryRequireReactNativePlatform();
  return dispatch(state, 'launch', {
    app_id: appId,
    device_hash: deviceHash,
    app_version: options?.appVersion,
    os_version: options?.osVersion ?? (platformModule ? String(platformModule.Version) : undefined),
    platform: options?.platform ?? (platformModule ? (platformModule.OS as string) : undefined),
    install_type: options?.installType,
    re_engagement: options?.reEngagement,
    days_since_last_seen: options?.daysSinceLastSeen,
  });
}

/**
 * Backend-supported as of 2026-08-29: `attribr-track` persists `event_name`/
 * `value`/`currency`/`metadata` as a distinct `attribr_raw_events` row
 * (event_type: 'custom'), separate from install/launch records — verified
 * against production. See CHANGELOG.md.
 */
export async function trackEvent(event: TrackEventInput): Promise<TrackResult> {
  const g = guard('trackEvent');
  if ('skip' in g) return g.skip;
  const { state } = g;

  const ctx = await resolveContext(state, 'trackEvent');
  if ('skip' in ctx) return ctx.skip;
  const { appId, deviceHash } = ctx;

  return dispatch(state, 'event', {
    app_id: appId,
    device_hash: deviceHash,
    event_name: event.name,
    value: event.value,
    currency: event.currency,
    metadata: event.metadata ?? {},
  });
}

/**
 * Reports an in-app purchase/subscription revenue event to Attribr.
 * Requires `supabaseAnonKey` in config — attribr-revenue has Supabase's
 * platform-level JWT gate enabled (unlike attribr-track/attribr-attribute),
 * so a call without a valid Authorization bearer token 401s before Attribr's
 * own validation ever runs. Rather than make that doomed network call, this
 * skips safely with a clear reason when supabaseAnonKey is missing.
 */
export async function trackRevenue(event: TrackRevenueInput): Promise<TrackResult> {
  const g = guard('trackRevenue');
  if ('skip' in g) return g.skip;
  const { state } = g;

  if (!state.config.supabaseAnonKey) {
    state.log.error(
      'trackRevenue skipped — supabaseAnonKey is required (attribr-revenue requires ' +
        'Authorization: Bearer <anon key> on top of X-Attribr-Key, or every call 401s)',
    );
    return skip('missing_supabase_anon_key');
  }

  const ctx = await resolveContext(state, 'trackRevenue');
  if ('skip' in ctx) return ctx.skip;
  const { appId, deviceHash } = ctx;

  const platformModule = tryRequireReactNativePlatform();
  const defaultStore = platformModule?.OS === 'ios' ? 'apple' : 'google';

  return dispatch(
    state,
    'revenue',
    {
      app_id: appId,
      device_hash: deviceHash,
      transaction_id: event.transactionId,
      amount: event.amount,
      currency: event.currency,
      product_id: event.productId,
      event_type: event.eventType ?? 'initial_purchase',
      store: event.store ?? defaultStore,
    },
    // attribr-revenue dedupes on (app_id, transaction_id): a replay is safe.
    { withAuth: true, dedupeKey: `revenue:${event.transactionId}` },
  );
}

/** Records referral/UTM/promoter attribution for an install. Posts to attribr-attribute. */
export async function attributeInstall(input: AttributeInstallInput): Promise<TrackResult> {
  const g = guard('attributeInstall');
  if ('skip' in g) return g.skip;
  const { state } = g;

  const ctx = await resolveContext(state, 'attributeInstall');
  if ('skip' in ctx) return ctx.skip;
  const { appId, deviceHash } = ctx;

  return dispatch(
    state,
    'attribute',
    {
      app_id: appId,
      device_hash: deviceHash,
      attribution_code: input.code,
      source: input.source,
      utm_source: input.utmSource,
      utm_campaign: input.utmCampaign,
    },
    { dedupeKey: `attribute:${input.source}:${input.code}` },
  );
}

/**
 * Erase this device's data on Attribr's servers (`attribr-delete-user-data`,
 * the same endpoint the native SDKs' `deleteAllData` uses). Not consent-gated:
 * erasure must stay possible after consent is withdrawn. Locally persisted,
 * not-yet-sent tracking requests are discarded first. With `storage`
 * injected, an unacknowledged erasure request is persisted and retried on
 * the next flush/foreground/launch; without it, a failed call must be
 * retried by the caller. The server rate-limits to 10 requests per device
 * per 24 h.
 *
 * Call `setConsent('revoked')` first (or alongside) if tracking should also
 * stop — otherwise later tracking calls will create data again.
 */
export async function deleteAllData(): Promise<TrackResult> {
  if (!_state) {
    console.error('[Attribr] deleteAllData() called before initialize() — ignored');
    return skip('not_initialized');
  }
  const state = _state;
  if (!state.config.apiKey) {
    state.log.warn('deleteAllData() skipped — no apiKey configured');
    return skip('missing_api_key');
  }
  if (state.queue) await state.queue.purge();

  const ctx = await resolveContext(state, 'deleteAllData');
  if ('skip' in ctx) return ctx.skip;
  const body = { app_id: ctx.appId, device_hash: ctx.deviceHash };

  if (!state.queue) {
    return post(state, ALLOWED_PATHS.delete, body, { requireConsent: false });
  }
  const enq = await state.queue.enqueue(
    { kind: 'delete', body, withAuth: false, dedupeKey: 'delete' },
    () => _state === state,
  );
  if (!enq) return skip('not_initialized');
  return sendEntry(state, enq.entry);
}

/**
 * Durable queue only: attempt to deliver everything persisted, now, ignoring
 * backoff. Call it from your own app-foreground / connectivity-restored
 * handler if you disable `queue.flushOnForeground`. Resolves with zero counts
 * when no `storage` was injected. Never throws.
 */
export async function flushQueue(): Promise<FlushResult> {
  if (!_state?.queue) return { sent: 0, remaining: 0 };
  return drain(_state, true);
}

/** Durable queue only: pending count and in-process drop counters. */
export async function getQueueStats(): Promise<QueueStats | null> {
  if (!_state?.queue) return null;
  await _state.queue.ready;
  return _state.queue.getStats();
}
