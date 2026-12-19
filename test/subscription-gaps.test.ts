import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { runCli } from '../src/cli/main.ts';
import { runDoctor } from '../src/cli/doctor.ts';
import { parseConfig } from '../src/config.ts';
import { openDataDir } from '../src/dataDir.ts';
import { buildSnapshot } from '../src/dashboard/snapshot.ts';
import { openDatabase } from '../src/db/database.ts';
import { openServices } from '../src/gateway.ts';
import { JobStore } from '../src/jobs/store.ts';
import { createLogger, silentLogger } from '../src/log.ts';
import { setProjectAccess } from '../src/oauth/projectAccess.ts';
import { webhooksSchema } from '../src/webhooks/config.ts';
import { MAX_JOB_BINDINGS, UNCOVERED_WINDOW_MS, WebhookStore, type NotificationCaller } from '../src/webhooks/store.ts';
import { testClock } from './helpers/clock.ts';
import { tempDir } from './helpers/tmp.ts';

const owner: NotificationCaller = { clientId: 'client-a', scopes: ['host:main:read', 'host:main:operate'] };
const other: NotificationCaller = { clientId: 'client-b', scopes: ['host:main:read', 'host:main:operate'] };

type Project = { alias: string; host: string; t3ProjectId?: string; runtimeMode: 'auto' };

function fixture(t: TestContext, settings: Record<string, unknown> = {}, projects: Project[] = []) {
  const dir = join(tempDir(t), 'data');
  const data = openDataDir(dir);
  const db = openDatabase(data.databasePath);
  t.after(() => db.close());
  const clock = testClock();
  const logs: Record<string, unknown>[] = [];
  const logger = createLogger({ sink: (line) => logs.push(JSON.parse(line) as Record<string, unknown>), clock });
  const store = new WebhookStore(db, clock, projects as never);
  const jobs = new JobStore(db, clock, logger, store);
  writeFileSync(join(dir, 'synthetic.key'), 'synthetic-key-1', { mode: 0o600 });
  const config = webhooksSchema.parse({ subscriptions: [{ id: 'bot', enabled: true, url: 'https://receiver.example.com/event',
    auth: { header: 'Authorization', secretFile: 'synthetic.key' }, events: ['idle', 'cancelled', 'needs_input'],
    ownerClientId: owner.clientId, hosts: ['main'], ...settings }] });
  store.reconcile(config, dir);
  const create = (id: string, extra: Record<string, string> = {}) => jobs.create({ id, clientId: owner.clientId, requestId: id, inputHash: id,
    projectAlias: 'pilot', hostId: 'main', t3ProjectId: 'project-1', task: 'Synthetic task', title: 'Synthetic title', branch: '', runtimeMode: 'auto', ...extra }).job;
  const toIdle = (id: string) => { jobs.transition(id, { from: ['queued', 'idle'], to: 'running' }); jobs.transition(id, { from: ['running'], to: 'idle' }); };
  const cancel = (id: string) => jobs.transition(id, { from: ['queued', 'idle'], to: 'cancelled' });
  const bindings = () => Number(db.prepare('SELECT COUNT(*) AS n FROM webhook_job_bindings').get()!.n);
  // Every newly queued job notice, in order; marks them sent (claim() hands out one per connection at a time).
  const delivered = () => {
    const ids = db.prepare("SELECT json_extract(payload, '$.jobId') AS id FROM webhook_deliveries WHERE state = 'pending' ORDER BY id").all().map((r) => String(r.id));
    db.prepare("UPDATE webhook_deliveries SET state = 'delivered', payload = NULL WHERE state = 'pending'").run();
    return ids;
  };
  const health = () => store.health('bot')[0]!.health;
  const pendingTypes = () => db.prepare("SELECT json_extract(payload, '$.type') AS type FROM webhook_deliveries WHERE state = 'pending' ORDER BY id")
    .all().map((r) => String(r.type));
  const unbound = () => logs.filter((line) => line.event === 'webhooks.owner_job_unbound');
  return { dir, db, clock, store, jobs, config, logs, create, toIdle, cancel, bindings, delivered, health, unbound, pendingTypes };
}

test('visibility: an owner job that matches all but a subscription is counted, and logged once with ids only', (t) => {
  const f = fixture(t);
  f.create('unbound1');
  f.toIdle('unbound1');
  f.toIdle('unbound1');
  assert.deepEqual(f.delivered(), [], 'nothing is sent without a subscription (unchanged)');
  assert.equal(f.health().uncoveredJobs, 1);
  assert.equal(f.health().lastUncoveredAt, new Date(f.clock()).toISOString());
  assert.equal(f.unbound().length, 1, 'once per connection and job');
  assert.deepEqual(Object.keys(f.unbound()[0]!).sort(), ['connectionId', 'event', 'jobId', 'level', 'time']);
  assert.deepEqual([f.unbound()[0]!.connectionId, f.unbound()[0]!.jobId, f.unbound()[0]!.level], ['bot', 'unbound1', 'warn']);
  f.create('other001', { clientId: other.clientId }); f.toIdle('other001');
  assert.equal(f.health().uncoveredJobs, 1, "another client's job is never the owner's gap");
  f.store.subscribe(owner, 'bot', 'unbound1');
  f.toIdle('unbound1');
  assert.deepEqual(f.delivered(), ['unbound1']);
  assert.equal(f.health().uncoveredJobs, 1, 'a later subscription does not undo the events already skipped');
  f.clock.advance(UNCOVERED_WINDOW_MS + 1);
  assert.equal(f.health().uncoveredJobs, 0, 'the count looks back seven days');
});

test('cleanup: a terminal job gives up its binding after its last notice is captured', (t) => {
  const f = fixture(t);
  for (let i = 0; i < MAX_JOB_BINDINGS; i++) {
    const id = `done${String(i).padStart(4, '0')}`;
    f.create(id); f.store.subscribe(owner, 'bot', id); f.cancel(id);
  }
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM webhook_deliveries').get()!.n, MAX_JOB_BINDINGS, 'every cancellation was still queued');
  assert.equal(f.bindings(), 0);
  f.create('fresh001');
  assert.doesNotThrow(() => f.store.subscribe(owner, 'bot', 'fresh001'));
});

test('cleanup: settling does not end a job, so its binding stays (later activity undoes a settlement)', (t) => {
  const f = fixture(t);
  f.create('settle01'); f.store.subscribe(owner, 'bot', 'settle01'); f.toIdle('settle01');
  f.jobs.claimSettlement(owner.clientId, 'req-1', { inputHash: 'h', jobId: 'settle01' });
  f.jobs.recordSettlement('settle01', owner.clientId, 'req-1', { settled: true, settledAt: new Date(0).toISOString() });
  assert.equal(f.jobs.settlementAcknowledged('settle01'), true);
  assert.equal(f.bindings(), 1);
});

test('cap without bindOwnerJobs: the least recently active idle job gives up its subscription, and it then counts as unsubscribed', (t) => {
  const f = fixture(t);
  for (let i = 0; i < MAX_JOB_BINDINGS; i++) {
    const id = `idle${String(i).padStart(4, '0')}`;
    f.create(id); f.store.subscribe(owner, 'bot', id); f.toIdle(id);
    f.clock.advance(1000);
  }
  f.toIdle('idle0000'); // now the most recently active
  f.delivered();
  f.create('newjob01');
  assert.deepEqual(f.store.subscribe(owner, 'bot', 'newjob01'), { evictedJobId: 'idle0001' });
  assert.equal(f.bindings(), MAX_JOB_BINDINGS);
  assert.deepEqual(f.store.subscribe(owner, 'bot', 'newjob01', ['idle']), { evictedJobId: null }, 'an existing subscription never evicts');
  f.toIdle('idle0001');
  assert.deepEqual(f.delivered(), []);
  assert.equal(f.health().uncoveredJobs, 1);
});

test('cap: no idle job to give up, or bindOwnerJobs on, still refuses at 100', (t) => {
  const f = fixture(t, { bindOwnerJobs: true });
  for (let i = 0; i < MAX_JOB_BINDINGS; i++) {
    const id = `opt${String(i).padStart(4, '0')}`;
    f.create(id); f.store.subscribe(owner, 'bot', id, undefined, true); f.toIdle(id);
  }
  f.create('last0001');
  assert.throws(() => f.store.subscribe(owner, 'bot', 'last0001', ['idle']), { code: 'invalid_argument' });
});

test("bindOwnerJobs: every gateway job of the owner is covered without work_subscribe; other clients', adopted and denied-project jobs are not", (t) => {
  const f = fixture(t, { bindOwnerJobs: true });
  f.db.prepare("INSERT INTO oauth_clients (id, name, redirect_uris, created_at) VALUES (?, 'Bot', '[]', 1)").run(owner.clientId);
  setProjectAccess(f.db, owner.clientId, [{ host: 'main', alias: 'pilot' }]);
  f.create('mine0001');
  f.create('other001', { clientId: other.clientId });
  f.create('adopted1'); f.db.prepare("UPDATE jobs SET origin = 'adopted' WHERE id = 'adopted1'").run();
  f.create('hidden01', { projectAlias: 'hidden', t3ProjectId: 'project-hidden' });
  for (const id of ['mine0001', 'other001', 'adopted1', 'hidden01']) f.cancel(id);
  assert.deepEqual(f.delivered(), ['mine0001']);
  assert.equal(f.bindings(), 0, 'default coverage takes no slot');
  assert.equal(f.unbound().length, 0);
});

test('bindOwnerJobs: remove opts a job out and survives a restart; events narrow it', (t) => {
  const f = fixture(t, { bindOwnerJobs: true });
  f.create('optout01'); f.create('narrow01');
  f.store.subscribe(owner, 'bot', 'optout01', undefined, true);
  f.store.subscribe(owner, 'bot', 'narrow01', ['idle']);
  const db = openDatabase(join(f.dir, 'gateway.db')); t.after(() => db.close());
  const restarted = new WebhookStore(db, f.clock);
  const jobs = new JobStore(db, f.clock, createLogger({ sink: () => {} }), restarted);
  jobs.transition('optout01', { from: ['queued'], to: 'running' }); jobs.transition('optout01', { from: ['running'], to: 'idle' });
  jobs.transition('narrow01', { from: ['queued'], to: 'running' }); jobs.transition('narrow01', { from: ['running'], to: 'needs_input' });
  jobs.transition('narrow01', { from: ['needs_input'], to: 'idle' });
  assert.deepEqual(restarted.claim(10, 30_000).map((c) => JSON.parse(c.payload).type), ['idle']);
  assert.equal(restarted.health('bot')[0]!.health.uncoveredJobs, 2, 'an opt-out and a narrowed event are both visible');
});

test('bindOwnerJobs: rotating the receiver key leaves every default-covered job covered', (t) => {
  const f = fixture(t, { bindOwnerJobs: true });
  f.create('rotate01');
  writeFileSync(join(f.dir, 'synthetic.key'), 'synthetic-key-2', { mode: 0o600 });
  f.store.reconcile(webhooksSchema.parse({ subscriptions: [f.config.subscriptions[0]] }), f.dir);
  f.cancel('rotate01');
  assert.deepEqual(f.delivered(), ['rotate01']);
});

test('bindOwnerJobs: host credential notices reach the owner through a default-covered job, not an opted-out one', (t) => {
  const f = fixture(t, { bindOwnerJobs: true, events: ['credential_alert', 'cancelled'] });
  f.create('cred0001');
  const notice = { eventId: 'synthetic-credential-1', type: 'credential_alert' as const, timestamp: new Date(f.clock()).toISOString(),
    feedSequence: null, feedCursor: null, host: 'main', reason: 'renewal_failed' as const, thresholdDays: null, expiresAt: null, alertId: 'synthetic-alert' };
  f.store.captureCredential(notice, []);
  assert.equal(f.store.claim(4, 30_000).length, 1);
  f.store.subscribe(owner, 'bot', 'cred0001', undefined, true);
  f.store.captureCredential({ ...notice, eventId: 'synthetic-credential-2' }, []);
  assert.equal(f.store.claim(4, 30_000).length, 0);
});

test('notifications for a job list only the caller-owned connections and the job events each sends', (t) => {
  const off = fixture(t);
  off.create('job00001');
  assert.deepEqual(off.store.jobNotifications(owner, 'job00001'), [{ connectionId: 'bot', events: [] }]);
  off.store.subscribe(owner, 'bot', 'job00001', ['idle']);
  assert.deepEqual(off.store.jobNotifications(owner, 'job00001'), [{ connectionId: 'bot', events: ['idle'] }]);
  assert.equal(off.store.jobNotifications(other, 'job00001'), undefined, 'a client that owns no connection gets no field');
  off.create('theirs01', { clientId: other.clientId });
  assert.deepEqual(off.store.jobNotifications(owner, 'theirs01'), [], "another client's job is never listed");
  assert.equal(off.store.jobNotifications({ ...owner, scopes: ['host:other:read'] }, 'job00001'), undefined);
  const on = fixture(t, { bindOwnerJobs: true, events: ['idle', 'credential_alert'] });
  on.create('job00002');
  assert.deepEqual(on.store.jobNotifications(owner, 'job00002'), [{ connectionId: 'bot', events: ['idle'] }], 'job events only');
});

test('config: bindOwnerJobs needs ownerClientId, unknown keys are still refused, and an absent key changes no stored setting', (t) => {
  const base = { id: 'bot', enabled: true, url: 'https://receiver.example.com/event', auth: { header: 'Authorization', secretFile: 'synthetic.key' } };
  assert.throws(() => webhooksSchema.parse({ subscriptions: [{ ...base, bindOwnerJobs: true }] }));
  assert.throws(() => webhooksSchema.parse({ subscriptions: [{ ...base, ownerClientId: 'client-a', hosts: ['main'], bindOwnerJob: true }] }));
  const f = fixture(t);
  const row = f.db.prepare('SELECT settings, revision FROM webhook_subscriptions').get()!;
  assert.equal('bindOwnerJobs' in JSON.parse(String(row.settings)), false);
  f.store.reconcile(webhooksSchema.parse({ subscriptions: [f.config.subscriptions[0]] }), f.dir);
  assert.equal(f.db.prepare('SELECT revision FROM webhook_subscriptions').get()!.revision, row.revision);
  assert.equal('bindOwnerJobs' in f.store.listConnections()[0]!, false);
});

test('non-goal: replay never invents an event the connection did not capture; work_feed covers it', (t) => {
  const f = fixture(t);
  f.create('late0001'); f.toIdle('late0001');
  f.store.subscribe(owner, 'bot', 'late0001');
  assert.equal(f.store.replayOwned(owner, 'bot', { afterCursor: '0' }).queued, 0);
});

test('a route revision change frees every slot (old-revision bindings never outlive it)', (t) => {
  const f = fixture(t);
  for (let i = 0; i < MAX_JOB_BINDINGS; i++) {
    const id = `full${String(i).padStart(4, '0')}`;
    f.create(id); f.store.subscribe(owner, 'bot', id);
  }
  f.create('next0001');
  assert.throws(() => f.store.subscribe(owner, 'bot', 'next0001'), { code: 'invalid_argument' });
  const before = String(f.db.prepare('SELECT revision FROM webhook_subscriptions').get()!.revision);
  f.store.reconcile(webhooksSchema.parse({ subscriptions: [{ ...f.config.subscriptions[0]!, url: 'https://new.example.com/event' }] }), f.dir);
  assert.notEqual(String(f.db.prepare('SELECT revision FROM webhook_subscriptions').get()!.revision), before);
  assert.equal(f.bindings(), 0, 'every binding of every revision is deleted');
  assert.doesNotThrow(() => f.store.subscribe(owner, 'bot', 'next0001'));
});

test('an unchanged config at restart keeps the revision and the bindings', (t) => {
  const f = fixture(t);
  f.create('keep0001'); f.store.subscribe(owner, 'bot', 'keep0001');
  f.store.reconcile(webhooksSchema.parse({ subscriptions: [f.config.subscriptions[0]] }), f.dir);
  assert.equal(f.bindings(), 1);
});

async function callText(agent: { client: { callTool(req: { name: string; arguments: Record<string, unknown> }): Promise<unknown> } },
  name: string, args: Record<string, unknown> = {}) {
  const result = await agent.client.callTool({ name, arguments: args }) as { isError?: boolean; structuredContent?: Record<string, unknown>; content: { text: string }[] };
  assert.notEqual(result.isError, true, `${name} failed`);
  return { structured: result.structuredContent!, text: result.content.map((c) => c.text).join('\n') };
}

test('MCP and dashboard: work_start and work_status tell the owner its notifications in the text; the dashboard flags a skipped job', async (t) => {
  const { startJobHarness, startJob, connectAgent, assertNotLogged } = await import('./helpers/jobs.ts');
  const h = await startJobHarness(t, { webhookSender: { autoStart: false } });
  const { db, webhooks, config, clock, registry, jobs } = h.gw.services;
  writeFileSync(join(h.gw.dataDir, 'synthetic.key'), 'synthetic-key', { mode: 0o600 });
  const subscription = { id: 'owned', enabled: true, url: 'https://receiver.example.com/event', auth: { header: 'Authorization', secretFile: 'synthetic.key' },
    hosts: ['main'], ownerClientId: h.agent.clientId, events: ['cancelled'] };
  webhooks.reconcile(webhooksSchema.parse({ subscriptions: [subscription] }), h.gw.dataDir);
  const startedCall = await callText(h.agent, 'work_start', { project: 'pilot', task: 'Synthetic notified task', requestId: 'notify-1' });
  const started = startedCall.structured as { job: { jobId: string } };
  assert.equal('notifications' in startedCall.structured, false);
  assert.match(startedCall.text, /Notifications: none of your notification connections will send events for this job/);
  const second = await connectAgent(t, h.gw, 'operate');
  const theirs = await startJob(second);
  const theirStatus = await callText(second, 'work_status', { jobId: theirs.jobId });
  assert.equal('notifications' in theirStatus.structured, false);
  assert.doesNotMatch(theirStatus.text, /Notifications:/, 'a client owning no connection gets no notifications line');
  await h.agent.call('work_cancel', { jobId: started.job.jobId });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM webhook_deliveries').get()!.n, 0);
  const lines = h.gw.logs.filter((line) => line.includes('webhooks.owner_job_unbound'));
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, new RegExp(`"connectionId":"owned","jobId":"${started.job.jobId}"`));
  assertNotLogged(h.gw, ['Synthetic notified task']);
  const snap = buildSnapshot({ config, db, clock, registry, store: jobs.store, engine: h.gw.gateway.engine,
    startedAt: clock(), mcpListen: 'test', lastChecks: () => null });
  const item = snap.attention.find((a) => a.ref === 'webhook:owned');
  assert.ok(item);
  assert.equal(item.action?.kind, 'view');
  webhooks.reconcile(webhooksSchema.parse({ subscriptions: [{ ...subscription, bindOwnerJobs: true }] }), h.gw.dataDir);
  const coveredCall = await callText(h.agent, 'work_start', { project: 'pilot', task: 'Synthetic covered task', requestId: 'notify-2' });
  const covered = coveredCall.structured as { job: { jobId: string } };
  assert.match(coveredCall.text, /Notifications: owned \(cancelled\)\./);
  await h.agent.call('work_cancel', { jobId: covered.job.jobId });
  assert.equal(webhooks.claim(4, 30_000).length, 1);
  const status = await callText(h.agent, 'work_status', { jobId: covered.job.jobId });
  assert.equal('notifications' in status.structured, false);
  assert.doesNotMatch(status.text, /Notifications:/, 'an ended job is covered by nothing');
});

const credentialNotice = (clock: () => number, eventId: string) => ({ eventId, type: 'credential_alert' as const, timestamp: new Date(clock()).toISOString(),
  feedSequence: null, feedCursor: null, host: 'main', reason: 'renewal_failed' as const, thresholdDays: null, expiresAt: null, alertId: 'synthetic-alert' });

function ownedSubscription(h: { agent: { clientId: string }; gw: { dataDir: string } }, extra: Record<string, unknown> = {}) {
  writeFileSync(join(h.gw.dataDir, 'synthetic.key'), 'synthetic-key', { mode: 0o600 });
  return webhooksSchema.parse({ subscriptions: [{ id: 'owned', enabled: true, url: 'https://receiver.example.com/event',
    auth: { header: 'Authorization', secretFile: 'synthetic.key' }, hosts: ['main'], ownerClientId: h.agent.clientId, events: ['cancelled'], ...extra }] });
}

function cliConfig(root: string) {
  const dataDir = join(root, 'data');
  const raw = {
    publicUrl: 'https://gateway.example.ts.net',
    hosts: [{ id: 'main', t3Url: 'http://127.0.0.1:1', access: 'full-access' }],
    projects: [{ alias: 'pilot', host: 'main', t3ProjectId: 'project-1', runtimeMode: 'auto' }],
    webhooks: { subscriptions: [{ id: 'bot', enabled: true, url: 'https://receiver.example.com/event',
      auth: { header: 'Authorization', secretFile: 'synthetic.key' }, ownerClientId: owner.clientId, hosts: ['main'], events: ['cancelled'] }] },
  };
  openDataDir(dataDir);
  writeFileSync(join(dataDir, 'synthetic.key'), 'synthetic-key', { mode: 0o600 });
  return { dataDir, raw, config: parseConfig(raw) };
}

test('work_notifications names an opted-out job in its text, not in subscriptions (output schema unchanged)', async (t) => {
  const { startJobHarness, startJob } = await import('./helpers/jobs.ts');
  const h = await startJobHarness(t, { webhookSender: { autoStart: false } });
  h.gw.services.webhooks.reconcile(ownedSubscription(h, { bindOwnerJobs: true, events: ['idle', 'cancelled'] }), h.gw.dataDir);
  const job = await startJob(h.agent);
  await h.agent.call('work_subscribe', { connectionId: 'owned', jobId: job.jobId, remove: true });
  const listed = await callText(h.agent, 'work_notifications');
  const connection = (listed.structured as { connections: { subscriptions: unknown[] }[] }).connections[0]!;
  assert.deepEqual(connection.subscriptions, []);
  assert.equal('bindOwnerJobs' in connection, false);
  assert.match(listed.text, /owned: covers every job you start through the gateway \(bindOwnerJobs\)/);
  assert.match(listed.text, new RegExp(`owned: opted out: ${job.jobId}\\.`));
  assert.doesNotMatch(listed.text, /did not send/);
  await h.agent.call('work_cancel', { jobId: job.jobId });
  const after = await callText(h.agent, 'work_notifications');
  const health = (after.structured as { connections: { health: Record<string, unknown> }[] }).connections[0]!.health;
  assert.equal('uncoveredJobs' in health || 'lastUncoveredAt' in health, false);
  assert.match(after.text, /owned: 1 of your job\(s\) had events in the last seven days that this connection did not send .*Use work_feed for them\./);
});

test('the transition that ends a job is judged by its subscription, events recorded with it included; then nothing covers it', (t) => {
  const end = (f: ReturnType<typeof fixture>, id: string) => {
    f.jobs.transition(id, { from: ['queued'], to: 'cancel_requested' });
    f.jobs.transition(id, { from: ['cancel_requested'], to: 'cancelled', detail: { reason: 'interrupted' },
      events: [{ type: 'pull_request_opened', detail: { reason: 'pull_request_opened' } }] });
  };
  const off = fixture(t, { events: ['cancelled', 'pull_request_opened'] });
  off.create('job00001');
  off.store.subscribe(owner, 'bot', 'job00001', ['cancelled', 'pull_request_opened']);
  end(off, 'job00001');
  assert.deepEqual(off.pendingTypes(), ['cancelled', 'pull_request_opened']);
  assert.equal(off.unbound().length, 0);
  assert.equal(off.bindings(), 0);
  const on = fixture(t, { bindOwnerJobs: true, events: ['cancelled', 'pull_request_opened'] });
  on.create('job00002');
  on.store.subscribe(owner, 'bot', 'job00002', undefined, true);
  end(on, 'job00002');
  assert.deepEqual(on.pendingTypes(), [], 'an opted-out job stays opted out through the transition that ends it');
  assert.equal(on.bindings(), 0);
});

test('bindOwnerJobs: an ended job, opted out or not, is no audience for host credential notices', (t) => {
  const f = fixture(t, { bindOwnerJobs: true, events: ['credential_alert', 'cancelled'] });
  f.create('cred0001');
  f.store.subscribe(owner, 'bot', 'cred0001', undefined, true);
  f.cancel('cred0001');
  f.store.captureCredential(credentialNotice(f.clock, 'synthetic-credential-1'), []);
  assert.equal(f.store.claim(4, 30_000).length, 0);
  f.create('cred0002');
  f.cancel('cred0002');
  f.delivered();
  f.store.captureCredential(credentialNotice(f.clock, 'synthetic-credential-2'), []);
  assert.equal(f.store.claim(4, 30_000).length, 0);
});

test('the skipped-jobs count judges each event by what the connection did when it happened', async (t) => {
  const { startJobHarness, startJob } = await import('./helpers/jobs.ts');
  const h = await startJobHarness(t, { webhookSender: { autoStart: false } });
  const { db, webhooks, config, clock, registry, jobs } = h.gw.services;
  webhooks.reconcile(ownedSubscription(h), h.gw.dataDir);
  const job = await startJob(h.agent);
  await h.agent.call('work_subscribe', { connectionId: 'owned', jobId: job.jobId });
  await h.agent.call('work_cancel', { jobId: job.jobId });
  assert.equal(webhooks.claim(4, 30_000).length, 1);
  assert.equal(webhooks.health('owned')[0]!.health.uncoveredJobs, 0, 'a subscribed job that ended was not skipped');
  const snap = buildSnapshot({ config, db, clock, registry, store: jobs.store, engine: h.gw.gateway.engine,
    startedAt: clock(), mcpListen: 'test', lastChecks: () => null });
  assert.equal(snap.attention.some((a) => a.ref === 'webhook:owned'), false);

  const on = fixture(t, { bindOwnerJobs: true });
  on.create('opt00001');
  on.store.subscribe(owner, 'bot', 'opt00001', undefined, true);
  on.toIdle('opt00001');
  on.cancel('opt00001');
  assert.equal(on.health().uncoveredJobs, 1, 'an opted-out job stays counted after it ends');
  assert.deepEqual(on.store.jobNotifications(owner, 'opt00001'), [], 'an ended job is covered by nothing');

  const cap = fixture(t);
  for (let i = 0; i < MAX_JOB_BINDINGS; i++) {
    const id = `idle${String(i).padStart(4, '0')}`;
    cap.create(id); cap.store.subscribe(owner, 'bot', id); cap.toIdle(id);
    cap.clock.advance(1000);
  }
  cap.create('newjob01');
  assert.deepEqual(cap.store.subscribe(owner, 'bot', 'newjob01'), { evictedJobId: 'idle0000' });
  assert.equal(cap.health().uncoveredJobs, 0, 'an evicted job counts only once it has a skipped event');
  cap.toIdle('idle0000');
  assert.equal(cap.health().uncoveredJobs, 1);
});

test('the count does not judge events from before the connection revision', (t) => {
  const f = fixture(t, { bindOwnerJobs: true });
  f.create('before01'); f.toIdle('before01');
  assert.deepEqual(f.delivered(), ['before01']);
  writeFileSync(join(f.dir, 'synthetic.key'), 'synthetic-key-2', { mode: 0o600 });
  f.store.reconcile(webhooksSchema.parse({ subscriptions: [f.config.subscriptions[0]] }), f.dir);
  assert.equal(f.health().uncoveredJobs, 0, 'a key rotation does not turn delivered events into skipped ones');
});

test('eviction never takes a job the owner can no longer see, and never names it', (t) => {
  const f = fixture(t, { projects: ['pilot', 'hidden'] });
  f.db.prepare("INSERT INTO oauth_clients (id, name, redirect_uris, created_at) VALUES (?, 'Bot', '[]', 1)").run(owner.clientId);
  f.create('hidden01', { projectAlias: 'hidden', t3ProjectId: 'project-hidden' });
  f.store.subscribe(owner, 'bot', 'hidden01');
  f.toIdle('hidden01');
  f.clock.advance(1000);
  setProjectAccess(f.db, owner.clientId, [{ host: 'main', alias: 'pilot', projectId: 'project-1' }]);
  for (let i = 0; i < MAX_JOB_BINDINGS - 1; i++) {
    const id = `pilot${String(i).padStart(3, '0')}`;
    f.create(id); f.store.subscribe(owner, 'bot', id); f.toIdle(id);
    f.clock.advance(1000);
  }
  f.create('pilotnew');
  assert.deepEqual(f.store.subscribe(owner, 'bot', 'pilotnew'), { evictedJobId: 'pilot000' });
  assert.ok(f.db.prepare("SELECT 1 FROM webhook_job_bindings WHERE job_id = 'hidden01'").get());
});

test('eviction never takes an idle job that waits on delegated work', (t) => {
  const f = fixture(t);
  f.create('coord001');
  f.store.subscribe(owner, 'bot', 'coord001');
  f.jobs.transition('coord001', { from: ['queued'], to: 'running' });
  f.jobs.transition('coord001', { from: ['running'], to: 'idle', changes: { delegatedWork: [{ itemId: 'child-1', position: 1, title: 'Synthetic child' }] } });
  f.clock.advance(1000);
  for (let i = 0; i < MAX_JOB_BINDINGS - 1; i++) {
    const id = `idle${String(i).padStart(4, '0')}`;
    f.create(id); f.store.subscribe(owner, 'bot', id); f.toIdle(id);
    f.clock.advance(1000);
  }
  f.create('newjob01');
  assert.deepEqual(f.store.subscribe(owner, 'bot', 'newjob01'), { evictedJobId: 'idle0000' });
});

test('bindOwnerJobs: subscribing with the connection events takes no slot, and clears a narrowed one', (t) => {
  const f = fixture(t, { bindOwnerJobs: true });
  for (let i = 0; i < MAX_JOB_BINDINGS; i++) {
    const id = `dflt${String(i).padStart(4, '0')}`;
    f.create(id); f.store.subscribe(owner, 'bot', id);
  }
  assert.equal(f.bindings(), 0);
  f.create('dfltlast');
  f.store.subscribe(owner, 'bot', 'dfltlast', ['idle']);
  assert.equal(f.bindings(), 1);
  f.store.subscribe(owner, 'bot', 'dfltlast', ['needs_input', 'idle', 'cancelled']);
  assert.equal(f.bindings(), 0, 'the full event set is the default again');
  f.toIdle('dfltlast');
  assert.deepEqual(f.delivered(), ['dfltlast']);
});

test('an ended job cannot be subscribed and holds no slot', (t) => {
  const f = fixture(t);
  f.create('dead0001');
  f.cancel('dead0001');
  assert.throws(() => f.store.subscribe(owner, 'bot', 'dead0001'), { code: 'job_state_conflict' });
  assert.deepEqual(f.store.subscribe(owner, 'bot', 'dead0001', undefined, true), { evictedJobId: null });
  const on = fixture(t, { bindOwnerJobs: true });
  on.create('dead0002');
  on.cancel('dead0002');
  assert.throws(() => on.store.subscribe(owner, 'bot', 'dead0002', ['idle']), { code: 'job_state_conflict' });
  on.store.subscribe(owner, 'bot', 'dead0002', undefined, true);
  assert.equal(f.bindings() + on.bindings(), 0);
});

test('webhooks list counts skipped jobs under the configured projects, as doctor and the dashboard do', async (t) => {
  const root = tempDir(t);
  const { dataDir, raw, config } = cliConfig(root);
  const configPath = join(root, 'config.json');
  writeFileSync(configPath, JSON.stringify(raw));
  const services = openServices({ config, dataDir, logger: silentLogger });
  services.webhooks.reconcile(config.webhooks, dataDir);
  services.db.prepare("INSERT INTO oauth_clients (id, name, redirect_uris, created_at) VALUES (?, 'Bot', '[]', 1)").run(owner.clientId);
  setProjectAccess(services.db, owner.clientId, [{ host: 'main', projectId: 'project-1' }]);
  services.jobs.store.create({ id: 'queued01', clientId: owner.clientId, requestId: 'queued01', inputHash: 'queued01',
    projectAlias: 'pilot', hostId: 'main', task: 'Synthetic task', title: 'Synthetic title', branch: '', runtimeMode: 'auto' });
  services.jobs.store.transition('queued01', { from: ['queued'], to: 'cancelled' });
  assert.equal(services.webhooks.health('bot')[0]!.health.uncoveredJobs, 1);
  await services.close();
  let out = '';
  const code = await runCli(['webhooks', 'list', '--config', configPath, '--data-dir', dataDir], { env: {}, out: (s) => { out += `${s}\n`; }, err: () => {} });
  assert.equal(code, 0);
  assert.equal((JSON.parse(out) as { health: { health: { uncoveredJobs: number } }[] }).health[0]!.health.uncoveredJobs, 1);
});

test("notifications are listed only for jobs work_subscribe accepts; the dashboard's advice follows bindOwnerJobs", async (t) => {
  const f = fixture(t);
  f.jobs.adopt({
    id: 'adopt001', projectAlias: 'pilot', hostId: 'main', t3ProjectId: 'project-1', state: 'idle',
    title: 'Adopted', branch: '', runtimeMode: 'auto', threadId: 'thread-1', threadTitle: 'Adopted',
    threadLink: null, lastRunId: null, pendingRequestIds: [], latestMessageExcerpt: null,
    latestMessageTruncated: false, latestActivityAt: null, readPosition: null, activityPosition: null,
    lastErrorCode: null, lastErrorMessage: null, delegatedWork: [], delegatedUntracked: 0, delegatedUntrackedRunId: null,
  }, { clientId: owner.clientId, requestId: 'adopt-1', inputHash: 'adopt-1' });
  assert.deepEqual(f.store.jobNotifications(owner, 'adopt001'), []);

  const { startJobHarness, startJob, connectAgent } = await import('./helpers/jobs.ts');
  const h = await startJobHarness(t, { webhookSender: { autoStart: false } });
  const { db, webhooks, config, clock, registry, jobs } = h.gw.services;
  webhooks.reconcile(ownedSubscription(h), h.gw.dataDir);
  const second = await connectAgent(t, h.gw, 'operate');
  const theirs = await startJob(second);
  const res = await h.agent.client.callTool({ name: 'work_status', arguments: { jobId: theirs.jobId } });
  assert.doesNotMatch((res.content as { text: string }[]).map((c) => c.text).join('\n'), /work_subscribe/);

  webhooks.reconcile(ownedSubscription(h, { bindOwnerJobs: true }), h.gw.dataDir);
  const mine = await startJob(h.agent);
  await h.agent.call('work_subscribe', { connectionId: 'owned', jobId: mine.jobId, remove: true });
  await h.agent.call('work_cancel', { jobId: mine.jobId });
  const snap = buildSnapshot({ config, db, clock, registry, store: jobs.store, engine: h.gw.gateway.engine,
    startedAt: clock(), mcpListen: 'test', lastChecks: () => null });
  const item = snap.attention.find((a) => a.ref === 'webhook:owned');
  assert.ok(item);
  assert.doesNotMatch(item.detail, /Turn on bindOwnerJobs/);
  assert.match(item.detail, /bindOwnerJobs is on/);
});

test('doctor judges a recent skipped job by the gateway clock', async (t) => {
  const { dataDir, config } = cliConfig(tempDir(t));
  const services = openServices({ config, dataDir, logger: silentLogger, clock: testClock(1_700_000_000_000) });
  t.after(() => services.close());
  services.webhooks.reconcile(config.webhooks, dataDir);
  services.jobs.store.create({ id: 'clock001', clientId: owner.clientId, requestId: 'clock001', inputHash: 'clock001',
    projectAlias: 'pilot', hostId: 'main', t3ProjectId: 'project-1', task: 'Synthetic task', title: 'Synthetic title', branch: '', runtimeMode: 'auto' });
  services.jobs.store.transition('clock001', { from: ['queued'], to: 'cancelled' });
  const result = (await runDoctor(services, dataDir)).find((r) => r.name === 'webhook bot')!;
  assert.equal(result.level, 'warn');
  assert.match(result.detail, /1 owner job\(s\) not subscribed/);
});

test('config: an absent bindOwnerJobs stores the same settings and identity as before the setting existed', (t) => {
  const f = fixture(t);
  const row = f.db.prepare('SELECT settings, identity FROM webhook_subscriptions WHERE id = ?').get('bot')!;
  const settings = { id: 'bot', enabled: true, url: 'https://receiver.example.com/event', auth: { header: 'Authorization', secretFile: 'synthetic.key' },
    hosts: ['main'], events: ['idle', 'cancelled', 'needs_input'], ownerClientId: owner.clientId, excerptChars: 0, allowLoopbackHttp: false };
  const route = { url: 'https://receiver.example.com/event', header: 'authorization', value: 'synthetic-key-1' };
  assert.equal(String(row.settings), JSON.stringify(settings));
  assert.equal(String(row.identity), createHash('sha256').update(JSON.stringify({ settings, route })).digest('hex'));
});
