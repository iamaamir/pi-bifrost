import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { codexSse } from './codex-allowance-host.mjs';

const scratch = process.env.D498_SCRATCH;
assert.ok(scratch);
const cwd = join(scratch, 'workspace'), agentDir = join(scratch, 'agent');
mkdirSync(join(scratch, 'home'), { recursive: true });
mkdirSync(join(cwd, '.pi'), { recursive: true });
process.env.HOME = join(scratch, 'home');
process.env.PI_CODING_AGENT_DIR = agentDir;
mkdirSync(agentDir, { recursive: true });
const account = 'fixture-account';
const token = 'e30.' + Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: account } })).toString('base64url') + '.fixture';
const gets = [], posts = [];
const realNow = Date.now;
const realMonotonic = performance.now.bind(performance);
let clockOffset = 0;
Date.now = () => realNow() + clockOffset;
Object.defineProperty(performance, 'now', { configurable: true, value: () => realMonotonic() + clockOffset });
const reset = Math.floor(Date.now() / 1000) + 3600;
const codexUsage = { used: 10, status: 200, hold: false, heldClosed: false };
const codexPath = '/backend-api/wham/usage';
const kimiPath = '/coding/v1/usages';

function codexPayload() {
  return { account_id: account, rate_limit: {
    primary_window: { used_percent: codexUsage.used, limit_window_seconds: 18000, reset_at: reset },
    secondary_window: { used_percent: 10, limit_window_seconds: 604800, reset_at: reset + 86400 },
  } };
}
const server = createServer((req, res) => {
  if (req.method === 'GET') {
    gets.push({ path: req.url, account: req.headers['chatgpt-account-id'], authorization: req.headers.authorization });
    assert.ok([codexPath, kimiPath].includes(req.url), 'only qualified usage endpoints may receive GETs');
    if (req.url === codexPath && codexUsage.hold) {
      res.once('close', () => { codexUsage.heldClosed = true; });
      return;
    }
    const status = req.url === codexPath ? codexUsage.status : 200;
    res.writeHead(status, { 'content-type': 'application/json', ...(status === 429 ? { 'retry-after': '180' } : {}) });
    const payload = req.url === codexPath
      ? codexPayload()
      : { usage: { limit: '100', used: '90', resetTime: new Date(reset * 1000).toISOString() },
        usages: { limit_7d: { used_ratio: 0.9, reset_time: new Date(reset * 1000).toISOString() } } };
    res.end(JSON.stringify(status === 200 ? payload : {}));
    return;
  }
  posts.push(req.url);
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  if (req.url === '/v1/chat/completions') {
    res.end('data: ' + JSON.stringify({
      id: 'fixture-other', object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: { content: 'alternative answer' }, finish_reason: 'stop' }],
    }) + '\n\ndata: [DONE]\n\n');
    return;
  }
  codexSse(res, 'fixture answer', 'active_' + posts.length);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const localOrigin = `http://127.0.0.1:${server.address().port}`;
process.env.BIFROST_TEST_ALLOWED_ORIGIN = localOrigin;
process.chdir(cwd);
writeFileSync(join(agentDir, 'auth.json'), '{}');
writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ transport: 'sse', retry: { enabled: false }, cacheWarming: 'off' }));
writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: {
  'openai-codex': { baseUrl: 'https://chatgpt.com/backend-api', api: 'openai-codex-responses', apiKey: token, models: [{ id: 'gpt-5.1-codex-mini', reasoning: false }] },
  'kimi-coding': { baseUrl: 'https://api.kimi.com/coding/v1', api: 'openai-completions', apiKey: 'fixture-kimi-key', models: [{ id: 'kimi-coding-code', reasoning: false }] },
  other: { baseUrl: localOrigin + '/v1', api: 'openai-completions', apiKey: 'fixture-other', models: [{ id: 'alternative', reasoning: false }] },
} }));
const configPath = join(cwd, '.pi', 'bifrost.json');
writeFileSync(configPath, JSON.stringify({ schemaVersion: 2, enabled: true, default: 'quick', strategy: 'first',
  models: { quick: ['openai-codex/gpt-5.1-codex-mini', 'other/alternative'], deep: ['kimi-coding/kimi-coding-code', 'other/alternative'] },
  rules: [{ pattern: 'route exercise', model: 'quick' }], classifier: { enabled: false }, cache: { enabled: false },
  affinity: { mode: 'off' }, economics: { mode: 'observe', admission: [], scopes: {
    quota: { kind: 'provider', provider: 'openai-codex' }, kimi: { kind: 'provider', provider: 'kimi-coding' } }, sources: [],
    dimout: { tiers: { quick: { scopeRef: 'quota', alternatives: ['other/alternative'] }, deep: { scopeRef: 'kimi', alternatives: ['other/alternative'] } } } } }));

const nativeFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const requestUrl = input instanceof URL ? input.href : typeof input === 'string' ? input : input.url;
  const url = new URL(requestUrl);
  if (url.origin === 'https://chatgpt.com' || url.origin === 'https://api.kimi.com') return nativeFetch(new URL(url.pathname + url.search, localOrigin), init);
  return nativeFetch(input, init);
};

const { createAgentSession, ModelRuntime, DefaultResourceLoader } = await import('@earendil-works/pi-coding-agent');
const extensionPath = join(process.env.D498_REPO, 'index.ts');
const { default: bifrost } = await import(pathToFileURL(extensionPath).href);
const runtime = await ModelRuntime.create({ authPath: join(agentDir, 'auth.json'), modelsPath: join(agentDir, 'models.json'), refreshOnCreate: false });
await runtime.refresh({ allowNetwork: false });
let inspect, context;
const extension = (pi) => {
  bifrost({ ...pi, registerCommand(name, definition) {
    if (name === 'bifrost') inspect = definition.handler;
    return pi.registerCommand(name, definition);
  } });
  pi.on('session_start', (_event, ctx) => { context = ctx; });
};
const loader = new DefaultResourceLoader({ cwd, agentDir, extensionFactories: [extension], noSkills: true, noPromptTemplates: true, noThemes: true });
await loader.reload();
async function inspectRules() {
  assert.ok(inspect && context);
  const before = gets.length;
  const lines = [];
  const oldError = console.error;
  console.error = (...args) => lines.push(args.join(' '));
  try { await inspect('inspect --json', { ...context, mode: 'print', hasUI: false }); }
  finally { console.error = oldError; }
  // Acquisition can finish concurrently with inspection. Exact GET counts are
  // checked after settlement by the caller, not during an outstanding read.
  assert.ok(gets.length >= before);
  const line = lines.find((item) => item.startsWith('[bifrost-json] '));
  assert.ok(line, lines.join('\n'));
  const report = JSON.parse(line.slice('[bifrost-json] '.length));
  return report.economics;
}

async function reloadEconomics(update) {
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  update(config.economics);
  writeFileSync(configPath, JSON.stringify(config));
  await inspect('reload', context);
}

async function waitUntil(predicate, message) {
  const deadline = realMonotonic() + 5000;
  while (!predicate() && realMonotonic() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(predicate(), message);
}

function ruleState(economics, scopeRef) {
  return economics.dimout.rules.find(rule => rule.scopeRef === scopeRef)?.state;
}

async function waitForRules(expectedCodex, expectedKimi, check = () => true) {
  const deadline = realMonotonic() + 5000;
  let economics;
  do {
    economics = await inspectRules();
    if (ruleState(economics, 'quota') === expectedCodex && ruleState(economics, 'kimi') === expectedKimi && check(economics)) return economics;
    await new Promise(resolve => setTimeout(resolve, 20));
  } while (realMonotonic() < deadline);
  assert.fail('unexpected native rule state: ' + JSON.stringify(economics.dimout.rules));
}

function countUsage(path) {
  return gets.filter(item => item.path === path).length;
}

function advance(ms) {
  clockOffset += ms;
}

async function turn(session, text) {
  const before = posts.length;
  await session.prompt('route exercise ' + text);
  assert.equal(posts.length, before + 1, 'one inference request per user turn');
}

async function assertRefresh(session, label, codexState, kimiState, expectedCodex, expectedKimi, check) {
  await turn(session, label);
  const deadline = realMonotonic() + 5000;
  while ((countUsage(codexPath) < expectedCodex || countUsage(kimiPath) < expectedKimi) && realMonotonic() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  const economics = await waitForRules(codexState, kimiState, check);
  assert.equal(countUsage(codexPath), expectedCodex, label + ': Codex request count');
  assert.equal(countUsage(kimiPath), expectedKimi, label + ': Kimi request count');
  return economics;
}

async function verifyRefreshJourney(session) {
  // Advance both clocks at the fixture boundary; no fabricated economic facts.
  // Actual provider responses traverse native auth, HTTP, publication and inspect.
  codexUsage.used = 90;
  advance(121_000);
  await assertRefresh(session, 'cross threshold', 'pressure', 'pressure', 2, 2);
  codexUsage.used = 10;
  advance(121_000);
  await assertRefresh(session, 'recover healthy', 'healthy', 'pressure', 3, 3);
  codexUsage.status = 401;
  advance(121_000);
  const denied = await assertRefresh(session, 'provider rejects credentials', 'inactive', 'pressure', 4, 4,
    economics => !economics.sources.some(source => source.scope === 'quota'));
  assert.equal(denied.sources.some(source => source.scope === 'quota'), false, 'denial must retire source registration');
  await assertRefresh(session, 'no immediate retry', 'inactive', 'pressure', 4, 4);
  codexUsage.status = 200;
  advance(121_000);
  await assertRefresh(session, 'automatic recovery', 'healthy', 'pressure', 5, 5);
  codexUsage.status = 429;
  advance(121_000);
  await assertRefresh(session, 'provider throttles usage', 'inactive', 'pressure', 6, 6,
    economics => economics.dimout.rules.find(rule => rule.scopeRef === 'quota')?.acquisitionReason === 'allowance.refresh_unavailable');
  advance(121_000);
  await assertRefresh(session, 'Retry-After still active', 'inactive', 'pressure', 6, 7);
  codexUsage.status = 200;
  advance(60_000);
  await assertRefresh(session, 'Retry-After elapsed', 'healthy', 'pressure', 7, 7);
}

async function verifyObservePolicyAndLifecycle(session, model) {
  codexUsage.used = 90;
  advance(121_000);
  await assertRefresh(session, 'observe pressure', 'pressure', 'pressure', countUsage(codexPath) + 1, countUsage(kimiPath) + 1);
  const before = gets.length;
  await turn(session, 'observe route unchanged');
  assert.notEqual(posts.at(-1), '/v1/chat/completions', 'observe must retain the primary model');
  await inspectRules();
  assert.equal(gets.length, before, 'fresh inspect and ordinary turn must not read usage');

  await reloadEconomics(economics => { economics.mode = 'policy'; });
  await waitForRules('pressure', 'pressure');
  await turn(session, 'policy prefers eligible alternative');
  assert.equal(posts.at(-1), '/v1/chat/completions', 'policy must actually dispatch the alternative');

  await session.setModel(model);
  const pinnedReads = gets.length;
  await turn(session, 'explicit physical model');
  assert.notEqual(posts.at(-1), '/v1/chat/completions', 'physical selection must not be overridden');
  assert.equal(gets.length, pinnedReads, 'pinned model must not acquire allowance');
  await session.setModel(runtime.getModel('bifrost', 'auto'));
  await turn(session, 'return to Auto');
  await waitForRules('pressure', 'pressure');

  // Hold a real usage request across an actual config reload. Disabling
  // must abort the old GET; no fixture publishes an automatic fact.
  codexUsage.hold = true;
  const heldReads = countUsage(codexPath);
  advance(121_000);
  await turn(session, 'held usage request does not block inference');
  await waitUntil(() => countUsage(codexPath) === heldReads + 1, 'held GET started');
  await reloadEconomics(economics => { economics.dimout.enabled = false; });
  await waitUntil(() => codexUsage.heldClosed, 'reload aborts held GET');
  const disabled = await inspectRules();
  assert.equal(disabled.dimout.enabled, false);
  assert.equal(disabled.sources.length, 0, 'disabled state must retire automatic sources');
  const disabledReads = gets.length;
  await turn(session, 'disabled routing continues');
  assert.equal(gets.length, disabledReads, 'disabled config must not acquire');

  codexUsage.hold = false;
  await reloadEconomics(economics => { economics.dimout.enabled = true; });
  await turn(session, 're-enabled routing');
  await waitForRules('pressure', 'pressure');
  await turn(session, 're-enabled policy prefers alternative');
  assert.equal(posts.at(-1), '/v1/chat/completions');
}

let session;
try {
  const model = runtime.getModel('openai-codex', 'gpt-5.1-codex-mini');
  ({ session } = await createAgentSession({ cwd, agentDir, modelRuntime: runtime, model, noTools: 'all', resourceLoader: loader }));
  await session.bindExtensions({ mode: 'print' });
  await session.setModel(runtime.getModel('bifrost', 'auto'));
  await assertRefresh(session, 'first native turn', 'healthy', 'pressure', 1, 1);
  const codex = gets.find((item) => item.path === codexPath);
  const kimi = gets.find((item) => item.path === kimiPath);
  assert.ok(codex && kimi);
  assert.equal(codex.account === account, true);
  assert.equal(codex.authorization === `Bearer ${token}`, true);
  assert.equal(kimi.account, undefined);
  assert.equal(kimi.authorization === 'Bearer fixture-kimi-key', true);
  const economics = await assertRefresh(session, 'fresh subsequent turn', 'healthy', 'pressure', 1, 1);
  assert.equal(economics.sources.length, 2);
  await verifyRefreshJourney(session);
  await verifyObservePolicyAndLifecycle(session, model);
  const before = gets.length;
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(gets.length, before, 'no background polling');
  console.log('D498_NATIVE_ACTIVE two host-auth bindings, healthy/pressure/healthy, denial/recovery, Retry-After, bounded demand, canonical inspect, no inference probe, observe/policy dispatch, pin, held-read disable/re-enable');
} finally {
  try { await session?.dispose(); } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}
