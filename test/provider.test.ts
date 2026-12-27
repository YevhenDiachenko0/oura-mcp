import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Fetch } from '../src/auth/oauth.js';
import { OuraAuth } from '../src/auth/oura_auth.js';
import { OuraProvider } from '../src/provider/oura_provider.js';

async function connect(respond: (url: URL, init: RequestInit) => Response, auth = new OuraAuth({ accessToken: 'secret-value' })) {
  const requests: { url: URL; init: RequestInit }[] = [];
  const fetchFn = (async (input: URL, init: RequestInit) => {
    requests.push({ url: new URL(input), init });
    return respond(new URL(input), init);
  }) as unknown as Fetch;
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '1.0.0' });
  await new OuraProvider(auth, fetchFn).getServer().connect(a);
  await client.connect(b);
  const call = async (name: string, args = {}) => {
    const result: any = await client.callTool({ name, arguments: args });
    return { isError: result.isError === true, text: result.content[0].text as string };
  };
  return { client, call, requests };
}

const page = (data: unknown[], next_token: string | null = null) => Response.json({ data, next_token });
const range = { startDate: '2026-10-10', endDate: '2026-10-10' };

test('lists 18 read-only tools and 16 resources', async () => {
  const { client } = await connect(() => page([]));
  const { tools } = await client.listTools();
  assert.equal(tools.length, 18);
  assert.ok(tools.every(t => t.annotations?.readOnlyHint));
  assert.deepEqual(tools.find(t => t.name === 'get_daily_sleep')?.inputSchema.required, ['startDate', 'endDate']);
  assert.equal((await client.listResources()).resources.length, 16);
});

test('only calls the Oura API over HTTPS, and refuses redirects', async () => {
  const { call, requests } = await connect(() => page([]));
  await call('get_daily_sleep', range);
  const [{ url, init }] = requests;
  assert.equal(url.origin + url.pathname, 'https://api.ouraring.com/v2/usercollection/daily_sleep');
  assert.equal((init.headers as Record<string, string>).Authorization, 'Bearer secret-value');
  assert.equal(init.redirect, 'error');
  assert.ok(init.signal);
});

test('follows pages and trims to the requested days', async () => {
  const { call, requests } = await connect(url => url.searchParams.get('next_token')
    ? page([{ day: '2026-10-10', score: 2 }, { day: '2026-10-11', score: 3 }])
    : page([{ day: '2026-10-09', score: 1 }], 'n'));
  assert.deepEqual(JSON.parse((await call('get_daily_sleep', range)).text).data, [{ day: '2026-10-10', score: 2 }]);
  assert.equal(requests[0].url.searchParams.get('start_date'), '2026-10-09');
  assert.equal(requests[0].url.searchParams.get('end_date'), '2026-10-11');
});

test('stops when pages never end', async () => {
  const { call, requests } = await connect(() => page([{ day: '2026-10-10' }], 'same'));
  const result = await call('get_daily_sleep', range);
  assert.ok(result.isError && /shorter time range/.test(result.text));
  assert.equal(requests.length, 200);
});

test('copes with a very large page', async () => {
  const big = Array.from({ length: 200_000 }, () => ({ bpm: 60 }));
  const { call } = await connect(url => url.searchParams.get('next_token') ? page(big) : page([], 'n'));
  assert.equal(JSON.parse((await call('get_heartrate')).text).data.length, 200_000);
});

test('leaves out bulky fields unless asked for', async () => {
  const { call, requests } = await connect(() => page([{ day: '2026-10-10', met: [1], score: 5 }]));
  assert.ok(!(await call('get_daily_activity', range)).text.includes('met'));
  assert.ok((await call('get_daily_activity', { ...range, fields: 'met, day' })).text.includes('met'));
  assert.equal(requests[1].url.searchParams.get('fields'), 'met,day');
});

test('rejects bad input before contacting Oura', async () => {
  const { call, requests } = await connect(() => page([]));
  const bad: [string, object][] = [
    ['get_daily_sleep', { startDate: '14-10-2026', endDate: '2026-10-14' }],
    ['get_daily_sleep', { startDate: '2026-02-31', endDate: '2026-03-01' }],
    ['get_daily_sleep', { startDate: '2026-10-11', endDate: '2026-10-10' }],
    ['get_daily_sleep', {}],
    ['get_daily_sleep', { ...range, fields: 'score&x=1' }],
    ['get_heartrate', { startDatetime: 'yesterday' }],
    ['get_heartrate', { startDatetime: '2026-10-11T00:00:00Z', endDatetime: '2026-10-10T00:00:00Z' }]
  ];
  for (const [name, args] of bad) assert.ok((await call(name, args)).isError, JSON.stringify(args));
  assert.equal(requests.length, 0);
});

test('explains HTTP errors, shortens them and hides the token', async () => {
  const { call, requests } = await connect(() => new Response('x'.repeat(5000), { status: 401 }));
  const result = await call('get_daily_sleep', range);
  assert.ok(result.isError && /invalid or expired/.test(result.text));
  assert.ok(result.text.length < 500 && !result.text.includes('secret-value'));
  assert.equal(requests.length, 1);
});

test('retries once with a renewed token after a 401', async () => {
  const auth = { getAccessToken: async (rejected?: string) => rejected ? 'fresh' : 'stale' } as unknown as OuraAuth;
  const { call, requests } = await connect((_url, init) =>
    (init.headers as Record<string, string>).Authorization === 'Bearer fresh' ? page([]) : new Response('', { status: 401 }), auth);
  assert.equal((await call('get_daily_sleep', range)).isError, false);
  assert.equal(requests.length, 2);
});

test('resources cover the last 7 days as JSON', async () => {
  const { client, requests } = await connect(() => page([]));
  const { contents } = await client.readResource({ uri: 'oura://daily_sleep' });
  assert.equal(contents[0].mimeType, 'application/json');
  const params = requests[0].url.searchParams;
  // 7 days, plus the extra day on each side
  assert.equal((Date.parse(params.get('end_date')!) - Date.parse(params.get('start_date')!)) / 86_400_000, 8);
});

test('the real process starts without credentials, logs nothing and explains how to sign in', async () => {
  const home = await mkdtemp(join(tmpdir(), 'oura-home-'));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(import.meta.dirname, '../src/index.js')],
    env: { HOME: home, USERPROFILE: home },
    stderr: 'pipe'
  });
  let log = '';
  transport.stderr?.on('data', chunk => { log += chunk; });
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(transport);
  try {
    const result: any = await client.callTool({ name: 'get_personal_info', arguments: {} });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /npm run login/);
    assert.equal(log, '');
  } finally {
    await client.close();
  }
});
