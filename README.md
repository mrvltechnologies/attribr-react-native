# @mrvltechnologies/attribr-react-native

**Tier 1 — JS-only React Native / Expo client for Attribr.** No native module,
no CocoaPods dependency, no Gradle dependency, no Web SDK equivalent (see
"What this is (and isn't)" below).

## What this is (and isn't)

This package standardizes the REST-client pattern that four MRVL RN/Expo apps
(ARK-by-MRVL, KonnectBusiness, KonnectbyMRVL, campus-fellowship-rn) were each
independently hand-rolling — with real, divergent bugs as a result:
`campus-fellowship-rn` posted to a non-existent endpoint, `KonnectBusiness`
omitted a required auth header, `KonnectbyMRVL`'s revenue path called a
native module that was never implemented. See `CHANGELOG.md` for the full
history this package is meant to prevent from recurring.

**This is Tier 1 — it does not yet cover:**

- SKAdNetwork conversion values (`registerSKAN`/`updateConversionValue` on
  the Swift SDK) — no Android equivalent exists either; this is inherently a
  native-platform concern.
- Native push-token registration for uninstall detection.
- Native uninstall detection.
- Automatic StoreKit / Google Play purchase hooks — you call `trackRevenue()`
  yourself, from your own IAP success handler, the same way every existing
  hand-rolled client in this portfolio already does.
- A native module or Expo config plugin.
- A Web/browser SDK. This package is React Native / Expo only — it does not
  run in, and is not tested against, a browser or Node web server environment.

Those are Tier 2 (or out of scope entirely), and not implemented in this
repo. Do not claim otherwise in any integration doc.

## Status

Public on npm. Originally built and pilot-tested internally across four MRVL
portfolio apps before public release — see `CHANGELOG.md` for the full pilot
history and version log.

## Install

```bash
npm install @mrvltechnologies/attribr-react-native
```

Peer dependencies (both optional, but required for the default device-hash
strategy — see "Device hash" below):

```bash
npx expo install expo-application expo-crypto
```

## Quick start

```ts
import * as Attribr from '@mrvltechnologies/attribr-react-native';

// Once, at app start:
Attribr.initialize({
  // Use a Client key (sdk_ingest scope) from Settings → API Keys, never a
  // Full key — this string ships inside your JS bundle and is extractable
  // by anyone who unpacks the app. A Client key can only submit events; it
  // cannot read your Attribr dashboard data even if extracted. See SECURITY.md.
  apiKey: 'attr_live_yourkey…',       // from your Attribr dashboard
  appId: 'com.yourcompany.yourapp',   // omit if expo-application is installed — it's read automatically
  supabaseAnonKey: 'eyJ...',          // required only for trackRevenue() — see below
  debug: __DEV__,
});

// After your GDPR/consent banner resolves:
Attribr.setConsent('granted');

// On every cold start / foreground:
await Attribr.trackLaunch();
```

**No network request is made before `setConsent('granted')`.** Every call
before that resolves immediately with `{ ok: false, skipped: true, reason:
'consent_not_granted' }` — never a crash, never a pending network request
firing later.

## API

```ts
initialize(config: AttribrConfig): void;
isConfigured(): boolean;
resetForTesting(): void;

setConsent(state: 'unknown' | 'granted' | 'revoked'): void;

trackLaunch(options?: TrackLaunchOptions): Promise<TrackResult>;
trackEvent(event: TrackEventInput): Promise<TrackResult>;
trackRevenue(event: TrackRevenueInput): Promise<TrackResult>;
attributeInstall(input: AttributeInstallInput): Promise<TrackResult>;

// Added (opt-in durable delivery + erasure) — see "Durable delivery":
deleteAllData(): Promise<TrackResult>;
flushQueue(): Promise<{ sent: number; remaining: number }>;
getQueueStats(): Promise<QueueStats | null>;
```

Every tracking call returns a `TrackResult` and **never throws** — matching
the "revenue tracking is non-critical, never block the purchase flow"
convention already used everywhere else in this portfolio:

```ts
interface TrackResult {
  ok: boolean;
  skipped?: boolean;   // true = no network request was attempted at all
  reason?: string;      // why it was skipped, e.g. 'consent_not_granted'
  status?: number;      // HTTP status, when a request was actually made
  error?: string;       // network-level error message, when applicable
}
```

Full type definitions are in `src/types.ts`. See `examples/basic-usage.ts`
for a worked example of every method.

## Durable delivery (opt-in) — read this before relying on counts

**Default behaviour is best-effort.** Without a `storage` adapter, every
tracking call makes exactly one request and returns the result. If the
network is down, the request fails and **nothing is retried or saved**; if the
app process is killed while a request is in flight, that event is **lost**.
Users on poor connectivity will therefore be under-counted unless you either
inject storage (below) or retry the returned `TrackResult` yourself.

To make delivery durable, inject any AsyncStorage-compatible adapter. The
package takes **no dependency** on a storage library:

```ts
import AsyncStorage from '@react-native-async-storage/async-storage';

Attribr.initialize({
  apiKey, appId,
  storage: AsyncStorage,          // opt-in
  queue: { maxItems: 100, maxAgeMs: 7 * 24 * 3600 * 1000, maxAttempts: 8 }, // all optional
});
```

MMKV needs a small adapter:

```ts
const storage = {
  getItem: (k: string) => mmkv.getString(k) ?? null,
  setItem: (k: string, v: string) => mmkv.set(k, v),
  removeItem: (k: string) => mmkv.delete(k),
};
```

What it does:

- **Write-ahead.** The request is persisted *before* it is sent and removed
  only when the server acknowledges it (or permanently rejects it with a
  non-retryable 4xx). Process death between send and acknowledgement leaves
  it on disk.
- **Recovery.** `initialize()` loads persisted requests. They are sent when
  consent is granted (`setConsent('granted')`), when the app returns to the
  foreground (if `react-native`'s `AppState` is available; disable with
  `queue.flushOnForeground: false`), from an in-process backoff timer, or on
  `flushQueue()`. **Consent is held in memory only** — call
  `setConsent('granted')` after launch from your own stored decision, as today.
- **Bounded.** At most `maxItems` pending requests (oldest evicted first),
  older than `maxAgeMs` discarded, `maxAttempts` budget for server-side 5xx/
  408/429 failures. Offline failures (no HTTP response) do **not** consume the
  attempt budget; they are bounded by age. Backoff is exponential with jitter.
  `getQueueStats()` reports pending and dropped counts.
- **Consent.** Nothing is persisted or sent while consent is not `granted`;
  the check is repeated at the moment of dispatch. `setConsent('revoked')`
  purges every persisted tracking request. A request already on the wire when
  consent is withdrawn cannot be recalled.
- **What is stored:** request path, `app_id`, the SHA-256 `device_hash` and
  the event fields. API keys are never persisted. Do not put PII in event
  `metadata` — it would be written to device storage.

Result shape: `TrackResult.queued === true` means "not yet acknowledged but
saved for retry" (`ok` is `false`); `eventId` is the request's stable retry
identity (generated once, unchanged across retries and restarts).

### Which calls are retried, and duplicates

The server (`attribr-track`, `attribr-revenue`) accepts **no idempotency key**
for events, so `eventId` is a client-side identity (it dedupes the local queue
and is stable across retries; it is not sent). Safety of replay therefore
depends on the call:

| Call | Persisted/retried | Why |
|---|---|---|
| `trackRevenue` | yes | Server dedupes on `(app_id, transaction_id)` — replay is safe. |
| `attributeInstall` | yes | Keyed per device/app; the same code+source is also deduped locally while pending. |
| `trackLaunch` | yes | The first launch is idempotent per `(app_id, device_hash)`. A *returning* launch replayed after a lost acknowledgement increments `launch_count` once more (small over-count; never an under-count). |
| `trackEvent` | **no** (opt in with `queue.retryCustomEvents: true`) | Not idempotent server-side: a retry after a lost acknowledgement creates a duplicate custom-event row. |

### Erasure — `deleteAllData()`

`deleteAllData()` calls `attribr-delete-user-data` (same endpoint as the native
SDKs), is **not** consent-gated, and discards locally queued tracking requests
first. With storage injected, an unacknowledged erasure request is persisted
(exempt from eviction and expiry) and retried — even if consent is never
granted again. The server allows 10 delete requests per device per 24 h. Call
`setConsent('revoked')` as well if tracking should stop; otherwise later
tracking calls will create data again.

### `trackEvent()` — backend-supported as of 2026-08-29

`attribr-track` now persists `name`/`value`/`currency`/`metadata` for
`trackEvent()` calls as a distinct row (`attribr_raw_events.event_type =
'custom'`), separate from install/launch records — confirmed against
production: the resulting row carries the exact `event_name`/`value`/
`currency`/`metadata` sent, and creates zero `attribr_installs` side effect
(a custom event does not require a prior `trackLaunch()` call and does not
consume install quota). Fixed at the backend in
`Attribr-by-MRVL/supabase/functions/attribr-track` — no change was needed
in this package, since the client was already sending the correct payload;
the backend simply wasn't reading it. See that repo's session notes for the
fix if you need the exact detail.

### `trackRevenue()` needs `supabaseAnonKey` — this is not optional

`attribr-revenue` (unlike `attribr-track`/`attribr-attribute`) has
Supabase's platform-level JWT gate enabled. A call with only `X-Attribr-Key`
401s **before Attribr's own validation code ever runs** — this exact bug was
independently found and fixed in both `KonnectBusiness` and `KonnectbyMRVL`
during this portfolio's hygiene work (see `CHANGELOG.md`). This package
requires `Authorization: Bearer <supabaseAnonKey>` on every `trackRevenue()`
call. If `supabaseAnonKey` isn't configured, `trackRevenue()` skips safely
(`reason: 'missing_supabase_anon_key'`) rather than making a call that's
guaranteed to fail.

`supabaseAnonKey` is Supabase's public/publishable anon key for Attribr's
project — safe to embed in client code by design, not a secret. Ask in the
Attribr dashboard or check an existing integration if you don't have it.

## Device hash

Attribr's backend requires a 64-character lowercase-hex SHA-256 string as
`device_hash` on every call — **never** a raw device identifier, and never
IDFA. The default strategy:

1. iOS: `Application.getIosIdForVendorAsync()` (IDFV) → SHA-256.
2. Android: `Application.getAndroidId()` → SHA-256.
3. Hashing via `expo-crypto`.

**Both `expo-application` and `expo-crypto` are optional peer dependencies.**
If they aren't installed (e.g. a bare React Native app with no Expo modules
at all), the default strategy throws `DeviceHashUnavailableError` internally
and every tracking call skips safely (`reason: 'device_hash_unavailable'`) —
it never falls back to sending something else in `device_hash`'s place.

**Known limitation:** there is no dependency-free way to get a stable,
privacy-safe device identifier in bare React Native without either Expo
modules or a real native module (Tier 2, not this package). If your app
can't install `expo-application`/`expo-crypto`, provide your own strategy:

```ts
Attribr.initialize({
  apiKey: '...',
  getDeviceHash: async () => {
    // Must resolve to a 64-char lowercase-hex string, e.g. SHA-256 of a
    // stable, install-scoped identifier your app already manages. Never
    // return a raw device ID, and never IDFA.
    return mySha256Hash;
  },
});
```

## Security

See `SECURITY.md`.

## License

MIT. Copyright 2026 MRVL Technologies.
