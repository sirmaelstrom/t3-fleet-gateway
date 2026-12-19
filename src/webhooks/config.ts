import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync, type Stats } from 'node:fs';
import { validateHeaderName, validateHeaderValue } from 'node:http';
import { join } from 'node:path';
import * as z from 'zod';
import { GatewayError } from '../errors.ts';

export const WEBHOOK_EVENTS = ['needs_input', 'idle', 'failed', 'cancelled', 'delegated_work_ended', 'running', 'pull_request_opened', 'pull_request_merged', 'credential_alert', 'credential_resolved'] as const;
export type WebhookEventType = (typeof WEBHOOK_EVENTS)[number];
export const DEFAULT_WEBHOOK_EVENTS: WebhookEventType[] = ['needs_input', 'idle', 'failed', 'cancelled', 'delegated_work_ended', 'credential_alert', 'credential_resolved'];
// Track schema-defaulted arrays without adding private parser metadata to persisted settings.
const defaultEventSelections = new WeakSet<object>();
const BLOCKED_HEADERS = new Set([
  'host', 'connection', 'content-length', 'content-type', 'transfer-encoding', 'te', 'trailer', 'upgrade', 'expect',
  'content-encoding', 'content-range', 'http2-settings', 'accept', 'accept-encoding', 'origin', 'referer', 'user-agent', 'via', 'forwarded', 'keep-alive',
]);

export function authHeaderAllowed(value: string): boolean {
  const name = value.toLowerCase();
  if (BLOCKED_HEADERS.has(name) || /^(proxy-|sec-|x-forwarded-)/.test(name)) return false;
  try { validateHeaderName(value); return true; } catch { return false; }
}

export function destinationAllowed(value: string, allowLoopbackHttp: boolean): boolean {
  try {
    const url = new URL(value);
    return !url.username && !url.password && !url.hash && !value.includes('#') &&
      (url.protocol === 'https:' || (allowLoopbackHttp && url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname)));
  } catch { return false; }
}

export const preciseFilters = {
  jobs: z.array(z.string().min(1).max(64)).min(1).max(100).optional(),
  clients: z.array(z.string().min(1).max(300)).min(1).max(100).optional(),
  events: z.array(z.enum(WEBHOOK_EVENTS)).min(1).max(WEBHOOK_EVENTS.length).optional(),
};
export type PreciseFilters = { jobs?: string[]; clients?: string[]; events?: WebhookEventType[] };

const subscriptionSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  enabled: z.boolean().default(false),
  // Omitted: the secret file holds the destination too, as {"url", "headerValue"} JSON (see loadRoute).
  url: z.string().min(1).max(4096).optional(),
  auth: z.strictObject({
    header: z.string().min(1).max(128).refine(authHeaderAllowed),
    // A filename within the private data directory, never an arbitrary path or symlink.
    secretFile: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/),
  }),
  projects: z.array(z.string().min(1).max(300)).min(1).max(100).optional(),
  hosts: z.array(z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/)).min(1).max(100).optional(),
  targets: z.array(z.strictObject({ host: z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/),
    projectId: z.string().min(1).max(300) })).min(1).max(100).optional(),
  ...preciseFilters,
  ownerClientId: z.string().min(1).max(300).optional(),
  bindOwnerJobs: z.boolean().optional(),
  events: z.array(z.enum(WEBHOOK_EVENTS)).min(1).max(WEBHOOK_EVENTS.length).default(() => {
    const events = [...DEFAULT_WEBHOOK_EVENTS];
    defaultEventSelections.add(events);
    return events;
  }),
  excerptChars: z.int().min(0).max(500).default(0),
  allowLoopbackHttp: z.boolean().default(false),
}).refine((value) => value.url === undefined || destinationAllowed(value.url, value.allowLoopbackHttp))
  .refine((value) => !value.ownerClientId || (!!value.hosts?.length && value.excerptChars === 0))
  .refine((value) => value.bindOwnerJobs === undefined || !!value.ownerClientId);

export const webhooksSchema = z.strictObject({
  subscriptions: z.array(subscriptionSchema).max(32).default([]),
}).refine(({ subscriptions }) => new Set(subscriptions.map((s) => s.id)).size === subscriptions.length);
export type WebhooksConfig = z.output<typeof webhooksSchema>;
export type SubscriptionConfig = WebhooksConfig['subscriptions'][number];
/** Omission preserves an existing route's event selection; explicit arrays are deliberate changes. */
export function usesDefaultEvents(subscription: SubscriptionConfig): boolean {
  return defaultEventSelections.has(subscription.events);
}
/** Private route material. Never returned by diagnostics or logged. */
export interface WebhookRoute { url: string; header: string; value: string }

const routeFileSchema = z.strictObject({ url: z.string().min(1).max(4096), headerValue: z.string() });

function privateRegularFile(stat: Stats): boolean {
  if (!stat.isFile() || stat.size > 8192) return false;
  // Windows has no POSIX mode bits (Node reports 666 for every file); the data directory's access list keeps it private, as in dataDir.ts.
  if (process.platform === 'win32') return true;
  return (stat.mode & 0o077) === 0 && (typeof process.getuid !== 'function' || stat.uid === process.getuid());
}

function openSecret(path: string): number {
  // Node's O_NOFOLLOW is 0 on Windows, so refuse a link there before opening it.
  if (process.platform === 'win32' && lstatSync(path).isSymbolicLink()) throw new Error();
  // Opening a FIFO without a writer would block before fstat can reject it. Regular files ignore O_NONBLOCK.
  return openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
}

/** With `url` in config the file is the bare header value; without it, the file is {"url", "headerValue"} JSON. */
function routeFromFile(subscription: SubscriptionConfig, text: string): { url: string; headerValue: string } {
  return subscription.url === undefined ? routeFileSchema.parse(JSON.parse(text))
    : { url: subscription.url, headerValue: text.replace(/\r?\n$/, '') };
}

export function loadRoute(subscription: SubscriptionConfig, dataDir: string): WebhookRoute {
  let fd: number | undefined;
  try {
    if (!authHeaderAllowed(subscription.auth.header)) throw new Error();
    fd = openSecret(join(dataDir, subscription.auth.secretFile));
    if (!privateRegularFile(fstatSync(fd))) throw new Error();
    const { url, headerValue: value } = routeFromFile(subscription, readFileSync(fd, 'utf8'));
    if (!destinationAllowed(url, subscription.allowLoopbackHttp) || !value.trim()) throw new Error();
    validateHeaderValue(subscription.auth.header, value);
    return { url, header: subscription.auth.header.toLowerCase(), value };
  } catch {
    // No filesystem path, header name/value, URL, or raw Node error crosses this boundary.
    throw new GatewayError('config_invalid', 'Webhook authentication or destination is invalid; check the private secret file and configuration.');
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
