export {
  initialize,
  isConfigured,
  resetForTesting,
  setConsent,
  trackLaunch,
  trackEvent,
  trackRevenue,
  attributeInstall,
  deleteAllData,
  flushQueue,
  getQueueStats,
} from './client';
export type { FlushResult } from './client';

export type {
  AttribrConfig,
  AttributeInstallInput,
  AttributionSource,
  ConsentState,
  Platform,
  RevenueEventType,
  Store,
  TrackEventInput,
  TrackLaunchOptions,
  TrackResult,
  TrackRevenueInput,
} from './types';

export type { AttribrStorage } from './storage';
export type { QueueOptions, QueueStats } from './queue';

export { DeviceHashUnavailableError, isValidDeviceHash } from './deviceHash';
