import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { startJobHarness } from './helpers/jobs.ts';

type Schema = Record<string, unknown> & { required?: string[]; properties?: Record<string, unknown> };
type Advertised = Record<string, { inputRequired: string[]; outputSchema?: Schema }>;

// From a469c1c's source: what its gateway sent in tools/list through this harness (each input's required fields, each output schema).
const SNAPSHOT = JSON.parse(readFileSync(new URL('./fixtures/tool-schemas-a469c1c.json', import.meta.url), 'utf8')) as Advertised;

const CACHED_CLIENTS = 'MCP clients cache the tool list and reject a result that carries a field the cached output schema does not allow ' +
  '(zod output schemas forbid extra properties), so any added, removed or loosened output field breaks a connected client until it reloads, ' +
  'and some never do. Put new information in the text summary. Changing test/fixtures/tool-schemas-a469c1c.json needs a decision about those clients.';

async function advertised(t: Parameters<typeof startJobHarness>[0]): Promise<Advertised> {
  const h = await startJobHarness(t);
  const { tools } = await h.agent.client.listTools();
  return Object.fromEntries(tools.map((tool) => [tool.name, { inputRequired: tool.inputSchema.required ?? [], outputSchema: tool.outputSchema as Schema | undefined }]));
}

/** Every way the advertised tools differ from the snapshot in what a cached client checks, one line per tool. */
function drift(snapshot: Advertised, current: Advertised): string[] {
  const problems: string[] = [];
  for (const name of new Set([...Object.keys(snapshot), ...Object.keys(current)])) {
    const before = snapshot[name];
    const now = current[name];
    if (!before || !now) { problems.push(`${name}: ${before ? 'removed' : 'added'} tool`); continue; }
    if (JSON.stringify(now.outputSchema) !== JSON.stringify(before.outputSchema)) problems.push(`${name}: output schema changed`);
    const newlyRequired = now.inputRequired.filter((field) => !before.inputRequired.includes(field));
    if (newlyRequired.length) problems.push(`${name}: input now requires ${newlyRequired.join(', ')}`);
  }
  return problems;
}

test('every tool advertises the output schema it had at a469c1c, and no input gained a required field', async (t) => {
  const current = await advertised(t);
  assert.deepEqual(drift(SNAPSHOT, current), [], CACHED_CLIENTS);
  for (const [name, tool] of Object.entries(SNAPSHOT)) assert.deepEqual(current[name]!.outputSchema, tool.outputSchema, `${name}: ${CACHED_CLIENTS}`);
});

test('the comparison catches a field added to any tool output', async (t) => {
  const current = await advertised(t);
  for (const name of Object.keys(current)) {
    const changed = structuredClone(current);
    const output = changed[name]!.outputSchema!;
    output.properties = { ...output.properties, addedField: { type: 'string' } };
    assert.deepEqual(drift(SNAPSHOT, changed), [`${name}: output schema changed`]);
  }
});
