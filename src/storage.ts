/**
 * Minimal key/value storage the integrator injects to make delivery durable.
 *
 * This package takes NO hard dependency on any storage library. The shape
 * below is a subset of `@react-native-async-storage/async-storage`'s API, so
 * `AsyncStorage` can be passed as-is. MMKV needs a three-line adapter — see
 * README "Durable delivery".
 *
 * Methods may be synchronous or asynchronous. Errors thrown or rejected by
 * the adapter never reach the caller of a tracking function; the queue
 * degrades to in-memory best-effort delivery and logs the failure.
 */
export interface AttribrStorage {
  getItem(key: string): Promise<string | null> | string | null;
  setItem(key: string, value: string): Promise<void> | void;
  removeItem(key: string): Promise<void> | void;
}
