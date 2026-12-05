import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseConfig } from '../src/config.ts';
import { MIGRATIONS, type Migration } from '../src/db/migrations.ts';
import { ERROR_CODES } from '../src/errors.ts';
import { gatewayTools, openServices } from '../src/gateway.ts';
import { silentLogger } from '../src/log.ts';
import { MIN_NODE_VERSIONS } from '../src/nodeVersion.ts';
import { OAUTH_ERROR_CODES } from '../src/oauth/errors.ts';
import { SUPPORTED_SCOPES } from '../src/oauth/scopes.ts';
import { DEFAULT_WEBHOOK_EVENTS } from '../src/webhooks/config.ts';
import { tempDir } from './helpers/tmp.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8');

function walkFiles(dir: string, filter: (rel: string) => boolean): string[] {
  const out: string[] = [];
  const visit = (abs: string) => {
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      const next = join(abs, entry.name);
      if (entry.isDirectory()) {
        visit(next);
      } else {
        const rel = relative(ROOT, next).replaceAll('\\', '/');
        if (filter(rel)) out.push(rel);
      }
    }
  };
  visit(join(ROOT, dir));
  return out.sort();
}

function stripComments(source: string): string {
  return source
    .replaceAll(/\/\*[\s\S]*?\*\//g, '')
    .replaceAll(/(^|[^:\\])\/\/.*$/gm, '$1');
}

function migrationDigest(m: Migration): string {
  const norm = (s: string) => s.replaceAll('\r\n', '\n').trim();
  const body = m.sql !== undefined ? `sql:${norm(m.sql)}` : `run:${norm(String(m.run))}`;
  return createHash('sha256')
    .update(`${m.version}:${m.name}:${Boolean(m.rebuildsTables)}:${body}`)
    .digest('hex')
    .slice(0, 16);
}

test('shipped GatewayError codes are never renamed or removed', () => {
  const shipped = [
    'config_not_found',
    'config_invalid',
    'data_dir_insecure',
    'database_error',
    'invalid_argument',
    'not_found',
    'host_not_found',
    'host_not_enrolled',
    'host_unreachable',
    'workspace_probe_unavailable',
    'workspace_probe_failed',
    'workspace_root_busy',
    't3_unauthorized',
    't3_timeout',
    't3_response_lost',
    't3_tool_failed',
    't3_invalid_response',
    'pairing_command_failed',
    'enrollment_failed',
    'insufficient_scope',
    'job_state_conflict',
    'request_id_conflict',
    'start_disabled',
    'discovery_disabled',
    'catalog_limit',
    'internal_error',
  ] as const;
  const current = new Set<string>(ERROR_CODES);
  assert.equal(current.size, ERROR_CODES.length, 'ERROR_CODES must not contain duplicates');
  for (const code of shipped) {
    assert.ok(current.has(code), `shipped ErrorCode "${code}" was removed or renamed`);
  }
});

test('shipped OAuthError codes are never renamed or removed', () => {
  const shipped = [
    'invalid_request',
    'invalid_client',
    'invalid_grant',
    'unauthorized_client',
    'unsupported_grant_type',
    'unsupported_response_type',
    'invalid_scope',
    'invalid_target',
    'access_denied',
    'invalid_redirect_uri',
    'invalid_client_metadata',
    'temporarily_unavailable',
  ] as const;
  const current = new Set<string>(OAUTH_ERROR_CODES);
  assert.equal(current.size, OAUTH_ERROR_CODES.length, 'OAUTH_ERROR_CODES must not contain duplicates');
  for (const code of shipped) {
    assert.ok(current.has(code), `shipped OAuthErrorCode "${code}" was removed or renamed`);
  }
});

test('migrations are strictly consecutive and shipped migrations 1..21 are immutable', () => {
  assert.ok(MIGRATIONS.length >= 21, `expected at least 21 migrations, found ${MIGRATIONS.length}`);
  for (let i = 0; i < MIGRATIONS.length; i++) {
    const m = MIGRATIONS[i]!;
    assert.equal(m.version, i + 1, `migration index ${i} must have version ${i + 1}`);
    assert.ok(m.name.trim().length > 0, `migration ${m.version} must have a non-empty name`);
    assert.ok(m.sql !== undefined || typeof m.run === 'function', `migration ${m.version} must define sql or run`);
  }
  // Frozen digests for shipped migrations 1..21: add new migrations at the end, never edit shipped ones.
  const shippedDigests: Record<number, string> = {
    1: '94d8f237430f7f91',
    2: 'e07e962010cdb1e6',
    3: '90d578023b78e346',
    4: '1960ceda8bcbfe9e',
    5: 'cba2d2a9b511bbb0',
    6: '38ad28a57638db55',
    7: '59282aeb0c60bc01',
    8: '5d72c9d8d85e9fe1',
    9: '3939d97091f2e973',
    10: '916ccd5d723108e2',
    11: 'ec7cf5f5eb364148',
    12: 'a46e9a3c2efd9eb4',
    13: '1d0c131c6d30ef2c',
    14: 'a70acf9864bb294d',
    15: '824205373beee8dd',
    16: '4c428ccd1f218a36',
    17: 'c1ca2a2296fbd555',
    18: 'de78de7e227c1820',
    19: '4f19b869501374d9',
    20: 'df6cd03ea787a8ed',
    21: '57bf587edfb23d91',
  };
  for (const [version, expected] of Object.entries(shippedDigests)) {
    const m = MIGRATIONS[Number(version) - 1]!;
    assert.equal(
      migrationDigest(m),
      expected,
      `shipped migration ${version} (${m.name}) was modified; migrations are append-only`,
    );
  }
});

test('outbound TLS verification is never disabled in production code', () => {
  const prodFiles = [...walkFiles('src', (rel) => /\.(ts|js)$/.test(rel)), ...walkFiles('bin', (rel) => /\.(ts|js)$/.test(rel))];
  for (const rel of prodFiles) {
    const code = stripComments(read(rel));
    assert.doesNotMatch(code, /rejectUnauthorized\s*:\s*false/, `${rel} must not disable TLS certificate verification`);
    assert.doesNotMatch(code, /NODE_TLS_REJECT_UNAUTHORIZED/, `${rel} must not reference NODE_TLS_REJECT_UNAUTHORIZED`);
  }
});

test('deploy/launchd/install.sh names the same minimum Node releases', () => {
  const install = read('deploy/launchd/install.sh');
  for (const version of MIN_NODE_VERSIONS) {
    assert.ok(install.includes(version), `deploy/launchd/install.sh must name Node ${version}`);
  }
});

test('DEFAULT_WEBHOOK_EVENTS stays fixed so default subscription identity does not drift implicitly', () => {
  assert.deepEqual(DEFAULT_WEBHOOK_EVENTS, [
    'needs_input',
    'idle',
    'failed',
    'cancelled',
    'delegated_work_ended',
    'credential_alert',
    'credential_resolved',
  ]);
  assert.equal(DEFAULT_WEBHOOK_EVENTS.includes('pull_request_opened'), false);
  assert.equal(DEFAULT_WEBHOOK_EVENTS.includes('pull_request_merged'), false);
  assert.equal(DEFAULT_WEBHOOK_EVENTS.includes('running'), false);
});

test('presentation layers never expose raw job.pullRequests without displayPullRequests', () => {
  const files = [
    ...walkFiles('src/mcp', (rel) => rel.endsWith('.ts')),
    ...walkFiles('src/webhooks', (rel) => rel.endsWith('.ts')),
    ...walkFiles('src/dashboard', (rel) => rel.endsWith('.ts')),
  ];
  for (const rel of files) {
    const lines = stripComments(read(rel)).split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      if (!/\bjob\.pullRequests\b/.test(line)) continue;
      // Allowed: passing into displayPullRequests(...), null checks, or reading .length only.
      const sanitized = line
        .replaceAll(/displayPullRequests\([^)]*job\.pullRequests[^)]*\)/g, '')
        .replaceAll(/\bjob\.pullRequests\s*(?:===|!==)\s*null\b/g, '')
        .replaceAll(/\bjob\.pullRequests\?\.length\b/g, '')
        .replaceAll(/\bjob\.pullRequests\.length\b/g, '');
      assert.doesNotMatch(
        sanitized,
        /\bjob\.pullRequests\b/,
        `${rel}:${i + 1} exposes job.pullRequests directly without displayPullRequests`,
      );
    }
  }
});

test('dashboard snapshot builder never imports downstream T3 clients or contacts T3', () => {
  const snapshot = stripComments(read('src/dashboard/snapshot.ts'));
  assert.doesNotMatch(snapshot, /from\s+['"][^'"]*\/t3\/(?:client|pairing)\b/, 'snapshot.ts must never import T3 client or pairing');
  assert.doesNotMatch(snapshot, /\bT3Client\b|\bregistry\.client\s*\(|\bregistry\.health\s*\(/, 'snapshot.ts must never contact T3');
});

test('only startGateway reconciles config-owned webhook subscriptions (never CLI or openServices)', () => {
  const srcFiles = walkFiles('src', (rel) => rel.endsWith('.ts'));
  for (const rel of srcFiles) {
    if (rel === 'src/webhooks/store.ts') continue;
    const code = stripComments(read(rel));
    if (!/\.reconcile\s*\(/.test(code)) continue;
    assert.equal(rel, 'src/gateway.ts', `${rel} must not call webhooks.reconcile()`);
    const openIdx = code.indexOf('export function openServices');
    const startIdx = code.indexOf('export async function startGateway');
    const recIdx = code.indexOf('.reconcile(');
    assert.ok(openIdx >= 0 && startIdx > openIdx, 'expected openServices before startGateway in src/gateway.ts');
    assert.ok(recIdx > startIdx, 'webhooks.reconcile() must only run inside startGateway, never openServices');
    assert.equal(code.indexOf('.reconcile(', recIdx + 1), -1, 'expected a single webhooks.reconcile() call in startGateway');
  }
});

test('job state updates in SQL occur only inside JobStore and schema migrations', () => {
  const srcFiles = walkFiles('src', (rel) => rel.endsWith('.ts'));
  for (const rel of srcFiles) {
    if (rel === 'src/jobs/store.ts' || rel === 'src/db/migrations.ts') continue;
    const code = stripComments(read(rel));
    assert.doesNotMatch(
      code,
      /\bUPDATE\s+jobs\s+SET\b[\s\S]{0,160}\bstate\s*=/i,
      `${rel} must change job state only through JobStore.transition`,
    );
  }
});

test('T3Client only sets readOnly: true for known read-only T3 tools', () => {
  const allowedReadOnlyTools = new Set([
    'list_thread_pull_requests',
    't3_environment_read',
    't3_project_list',
    'orchestrator_capabilities',
    't3_thread_read',
    't3_thread_list',
    't3_thread_search',
    't3_pending_request_list',
    't3_pending_request_read',
  ]);
  const clientSource = stripComments(read('src/t3/client.ts'));
  const callRe = /this\.callTool\(\s*'([^']+)'[\s\S]*?\);/g;
  let checked = 0;
  for (const match of clientSource.matchAll(callRe)) {
    const toolName = match[1]!;
    const callText = match[0];
    if (/\breadOnly\s*:\s*true\b/.test(callText)) {
      checked++;
      assert.ok(
        allowedReadOnlyTools.has(toolName),
        `T3Client.callTool('${toolName}') must not set readOnly: true`,
      );
    }
  }
  assert.ok(checked >= 8, `expected at least 8 readOnly T3 calls in src/t3/client.ts, found ${checked}`);
});

test('test fakes and scripts do not reset connections on accept (Node 26/macOS setTypeOfService race)', () => {
  const files = [
    ...walkFiles('test/helpers', (rel) => /\.(ts|js)$/.test(rel)),
    ...walkFiles('scripts', (rel) => /\.(ts|js)$/.test(rel)),
  ];
  for (const rel of files) {
    const code = stripComments(read(rel));
    const onConnRe = /\.on\(\s*['"]connection['"]\s*,[\s\S]{0,220}\)/g;
    for (const match of code.matchAll(onConnRe)) {
      const snippet = match[0];
      if (/\.(destroy|resetAndDestroy)\s*\(/.test(snippet)) {
        assert.match(
          snippet,
          /\.once\(\s*['"]data['"]|\.on\(\s*['"]data['"]/,
          `${rel} must wait for request data before destroying a socket in a connection handler`,
        );
      }
    }
  }
});

test('every tool registered in gatewayTools has a unique name, description, valid scope and zod schemas', async (t) => {
  const dir = tempDir(t, 't3fg-invariants-');
  const config = parseConfig({
    publicUrl: 'https://gateway.example.ts.net',
    hosts: [{ id: 'main', t3Url: 'http://127.0.0.1:9' }],
  });
  const services = openServices({ config, dataDir: dir, logger: silentLogger });
  try {
    const tools = gatewayTools(services);
    assert.ok(tools.length >= 10, `expected gatewayTools to register tools, got ${tools.length}`);
    const validScopes = new Set<string>(SUPPORTED_SCOPES);
    const names = new Set<string>();
    for (const tool of tools) {
      assert.match(tool.name, /^[a-z][a-z0-9_]*$/, `invalid tool name: ${tool.name}`);
      assert.equal(names.has(tool.name), false, `duplicate tool name: ${tool.name}`);
      names.add(tool.name);
      assert.ok(tool.title.trim().length > 0, `${tool.name} needs a non-empty title`);
      assert.ok(tool.description.trim().length >= 20, `${tool.name} needs a meaningful LLM description`);
      assert.ok(validScopes.has(tool.scope), `${tool.name} has invalid scope: ${tool.scope}`);
      assert.equal(typeof tool.readOnly, 'boolean', `${tool.name} readOnly must be boolean`);
      assert.equal(typeof tool.inputSchema?.safeParse, 'function', `${tool.name} missing zod inputSchema`);
      assert.equal(typeof tool.outputSchema?.safeParse, 'function', `${tool.name} missing zod outputSchema`);
    }
  } finally {
    await services.close();
  }
});

test('JobStore.list mine scope includes operator-adopted standing jobs even when includeAdopted is false', async (t) => {
  const dir = tempDir(t, 't3fg-invariants-mine-');
  const config = parseConfig({
    publicUrl: 'https://gateway.example.ts.net',
    hosts: [{ id: 'main', t3Url: 'http://127.0.0.1:9' }],
  });
  const services = openServices({ config, dataDir: dir, logger: silentLogger });
  try {
    const store = services.jobs.store;
    const own = store.create({
      id: 'job-own-1',
      clientId: 'client-a',
      requestId: 'req-a',
      inputHash: 'hash-a',
      projectAlias: 'pilot',
      hostId: 'main',
      task: 'Synthetic task A',
      title: 'Own job',
      branch: 'fleet/own',
      runtimeMode: 'auto',
    }).job;
    const other = store.create({
      id: 'job-other-1',
      clientId: 'client-b',
      requestId: 'req-b',
      inputHash: 'hash-b',
      projectAlias: 'pilot',
      hostId: 'main',
      task: 'Synthetic task B',
      title: 'Other job',
      branch: 'fleet/other',
      runtimeMode: 'auto',
    }).job;
    const standing = store.adopt({
      id: 'job-standing-1',
      projectAlias: 'pilot',
      hostId: 'main',
      t3ProjectId: 'project-1',
      state: 'idle',
      title: 'Standing coordinator',
      branch: 'main',
      runtimeMode: 'auto',
      threadId: 'thread-standing-1',
      threadTitle: 'Standing coordinator',
      threadLink: 't3-thread://v1/thread-standing-1',
      lastRunId: null,
      pendingRequestIds: [],
      latestMessageExcerpt: null,
      latestMessageTruncated: false,
      latestActivityAt: null,
      readPosition: 0,
      activityPosition: 0,
      lastErrorCode: null,
      lastErrorMessage: null,
      delegatedWork: [],
      delegatedUntracked: 0,
      delegatedUntrackedRunId: null,
    }).job;

    const mineIds = new Set(store.list({ clientId: 'client-a', includeAdopted: false, limit: 20 }).map((j) => j.id));
    assert.equal(mineIds.has(own.id), true, 'mine filter must include caller own job');
    assert.equal(mineIds.has(standing.id), true, 'mine filter must include operator-adopted standing job');
    assert.equal(mineIds.has(other.id), false, 'mine filter must exclude another client non-standing job');
  } finally {
    await services.close();
  }
});

test('no code, script, deploy template or workflow references deleted markdown docs', () => {
  const dirs = ['src', 'scripts', 'bin', 'deploy', '.github'];
  const files = dirs.flatMap((d) => walkFiles(d, (rel) => /\.(ts|js|sh|yml|yaml|md)$/.test(rel)));
  const deletedRef = /\b(?:docs\/(?:[a-z0-9_/-]+)\.md|CONTRIBUTING\.md|CHANGELOG\.md)\b/;
  for (const rel of files) {
    assert.doesNotMatch(read(rel), deletedRef, `${rel} references a removed markdown document`);
  }
});
