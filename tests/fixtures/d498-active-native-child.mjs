import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, writeFileSync } from 'node:fs';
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
const reset = Math.floor(Date.now() / 1000) + 3600;
const server = createServer((req, res) => {
  if (req.method === 'GET') {
    gets.push({ path: req.url, account: req.headers['chatgpt-account-id'], authorization: req.headers.authorization });
    res.writeHead(200, { 'content-type': 'application/json' });
    const payload = req.url === '/backend-api/wham/usage'
      ? { account_id: account, rate_limit: { primary_window: { used_percent: 90, limit_window_seconds: 18000, reset_at: reset } } }
      : { usage: { limit: '100', used: '90', resetTime: new Date(reset * 1000).toISOString() },
        usages: { limit_7d: { used_ratio: 0.9, reset_time: new Date(reset * 1000).toISOString() } } };
    res.end(JSON.stringify(payload));
    return;
  }
  posts.push(req.url);
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  codexSse(res, 'fixture answer', 'active_' + posts.length);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const localOrigin = `http://127.0.0.1:${server.address().port}`;
process.env.BIFROST_TEST_ALLOWED_ORIGIN = localOrigin;
process.chdir(cwd);
writeFileSync(join(agentDir, 'auth.json'), '{}');
writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ transport: 'sse', retry: { enabled: false }, cacheWarming: 'off' }));
writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: {
  'openai-codex': { baseUrl: 'https://chatgpt.com', api: 'openai-codex-responses', apiKey: token, models: [{ id: 'gpt-5.1-codex-mini', reasoning: false }] },
  'kimi-coding': { baseUrl: 'https://api.kimi.com', api: 'openai-completions', apiKey: 'fixture-kimi-key', models: [{ id: 'kimi-coding-code', reasoning: false }] },
  other: { baseUrl: 'https://other.example', api: 'openai-completions', apiKey: 'fixture-other', models: [{ id: 'alternative', reasoning: false }] },
} }));
writeFileSync(join(cwd, '.pi', 'bifrost.json'), JSON.stringify({ schemaVersion: 2, enabled: true, default: 'quick',
  models: { quick: ['openai-codex/gpt-5.1-codex-mini'], deep: ['kimi-coding/kimi-coding-code'] }, classifier: { enabled: false }, cache: { enabled: false },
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
let session;
try {
  const model = runtime.getModel('openai-codex', 'gpt-5.1-codex-mini');
  ({ session } = await createAgentSession({ cwd, agentDir, modelRuntime: runtime, model, noTools: 'all', resourceLoader: loader }));
  await session.bindExtensions({ mode: 'print' });
  await session.setModel(runtime.getModel('bifrost', 'auto'));
  await session.prompt('native active allowance fixture');
  for (let i = 0; i < 300 && gets.length < 2; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(gets.length, 2, 'session activation performs one bounded GET per configured provider');
  const codex = gets.find((item) => item.path === '/backend-api/wham/usage');
  const kimi = gets.find((item) => item.path === '/coding/v1/usages');
  assert.ok(codex && kimi);
  assert.equal(codex.account === account, true);
  assert.equal(codex.authorization === `Bearer ${token}`, true);
  assert.equal(kimi.account, undefined);
  assert.equal(kimi.authorization === 'Bearer fixture-kimi-key', true);
  assert.equal(posts.length, 1, 'Auto dispatch remains one inference request');
  await session.prompt('subsequent native turn');
  assert.equal(gets.length, 2, 'fresh evidence suppresses a subsequent-turn read');
  assert.equal(posts.length, 2, 'subsequent work still dispatches normally');
  assert.ok(inspect && context);
  const before = gets.length;
  const lines = [];
  const oldError = console.error;
  console.error = (...args) => lines.push(args.join(' '));
  try { await inspect('inspect --json', { ...context, mode: 'print', hasUI: false }); }
  finally { console.error = oldError; }
  assert.equal(gets.length, before, 'inspect issues no usage request');
  const line = lines.find((item) => item.startsWith('[bifrost-json] '));
  assert.ok(line, lines.join('\n'));
  const report = JSON.parse(line.slice('[bifrost-json] '.length));
  assert.equal(report.economics.sources.length, 2);
  assert.ok(report.economics.dimout.rules.some((rule) => rule.scopeRef === 'quota'));
  assert.ok(report.economics.dimout.rules.some((rule) => rule.scopeRef === 'kimi'));
  console.log('D498_NATIVE_ACTIVE physical/Auto, two host-auth bindings, bounded GETs, canonical inspect, no inference probe');
} finally {
  try { session?.dispose(); } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}
