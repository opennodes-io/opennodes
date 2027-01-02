// Ollama cloud models in a signed-in local (or LAN) Ollama: they sit in /api/tags beside the local
// ones, but run on ollama.com. The router must not treat them as the user's own machine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp, listen, closeApp, sendJson, readJson } from '@opennodes/core';
import { startOllamaRouter } from '@opennodes/ollama-router';
import { isOllamaCloudModel } from '@opennodes/ollama-router/src/translate.js';

const CLOUD = { name: 'kimi-k3:cloud', remote_model: 'kimi-k3', remote_host: 'https://ollama.com', details: { family: 'kimi', parameter_size: '1000B' } };
const LOCAL = { name: 'tiny:latest', details: { family: 'tiny', parameter_size: '1.0B' } };
// Demanding enough that the advisor wants the strongest model it may use.
const HARD = 'Design a distributed consensus protocol, prove its safety, and implement it in Rust with tests. Reply to jane@example.org.';
const PRESETS = ['auto', 'auto-cheap', 'auto-fast', 'auto-quality', 'auto-private', 'auto-ca', 'auto-eu'];

/** A fake Ollama that records every inference request it gets: { path, model, body }. */
async function fakeOllama(t, models, { showFails = false } = {}) {
  const hits = [];
  const text = (b) => `echo: ${b.messages?.at(-1)?.content ?? b.prompt}`;
  const infer = (path, reply) => ['POST', path, async (req, res) => {
    const body = await readJson(req);
    hits.push({ path, model: body.model, body: JSON.stringify(body) });
    sendJson(res, 200, reply(body));
  }];
  const app = createApp([
    ['GET', '/api/tags', (req, res) => sendJson(res, 200, { models: models.map((m) => ({ size: 10, digest: 'abc', modified_at: '2026-12-01T00:00:00Z', ...m, model: m.name })) })],
    ['POST', '/api/show', async (req, res) => {
      const { model } = await readJson(req);
      if (showFails) return sendJson(res, 502, { error: 'remote model details are unavailable' });
      const m = models.find((x) => x.name === model);
      sendJson(res, 200, { details: m?.details, model_info: { 'x.context_length': 262144 }, capabilities: ['completion', 'tools'], ...(m?.show ?? {}) });
    }],
    infer('/api/chat', (b) => ({ model: b.model, message: { role: 'assistant', content: text(b) }, done: true, prompt_eval_count: 5, eval_count: 2 })),
    infer('/api/generate', (b) => ({ model: b.model, response: text(b), done: true, prompt_eval_count: 5, eval_count: 2 })),
    infer('/v1/chat/completions', (b) => ({ id: 'x', object: 'chat.completion', model: b.model, choices: [{ index: 0, message: { role: 'assistant', content: text(b) }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2 } })),
  ]);
  const port = await listen(app, 0);
  t.after(() => closeApp(app));
  return { origin: `http://127.0.0.1:${port}`, hits };
}

async function setup(t, models, { fake = {}, ...options } = {}) {
  const ollama = await fakeOllama(t, models, fake);
  const router = await startOllamaRouter({ port: 0, ollama: ollama.origin, mdns: false, log: () => {}, ...options });
  t.after(() => router.close());
  const post = (path, body, headers = {}) => fetch(`${router.origin}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const chat = (model, content = HARD, headers) => post('/api/chat', { model, messages: [{ role: 'user', content }], stream: false }, headers);
  const admin = async (path) => (await fetch(`${router.origin}${path}`, { headers: { authorization: `Bearer ${router.token}` } })).json();
  return { ollama, router, post, chat, admin };
}

test('cloud model detection: remote fields in tags or show, or Ollama\'s own name suffix', () => {
  assert.ok(isOllamaCloudModel({ name: 'assistant:latest', remote_host: 'https://ollama.com' }), 'a renamed cloud model');
  assert.ok(isOllamaCloudModel({ name: 'assistant:latest', remote_model: 'kimi-k3' }));
  assert.ok(isOllamaCloudModel({ name: 'assistant:latest' }, { remote_host: 'https://ollama.com' }), 'only /api/show says so');
  for (const name of ['kimi-k3:cloud', 'gpt-oss:120b-cloud', 'me/kimi-k3:Cloud']) assert.ok(isOllamaCloudModel({ name }), name);
  for (const name of ['tiny:latest', 'cloud:latest', 'my-cloud:7b', 'my-cloud', 'me/cloud']) assert.ok(!isOllamaCloudModel({ name }), name);
});

test('auto models never pick a cloud model, local or on a LAN peer', async (t) => {
  const peer = await fakeOllama(t, [CLOUD]);
  const { ollama, chat, admin } = await setup(t, [LOCAL, CLOUD], { peers: [peer.origin] });
  for (const model of PRESETS) {
    assert.equal((await chat(model)).status, 200, model);
    assert.equal(ollama.hits.at(-1).model, 'tiny:latest', `${model} stays on this machine`);
    assert.equal((await admin('/router/advice')).left_out_cloud, 2, `${model} says what it left out`);
  }
  assert.equal(ollama.hits.length, PRESETS.length);
  assert.equal(peer.hits.length, 0);
});

test('with only a cloud model, auto models fail and nothing is sent', async (t) => {
  const { ollama, chat } = await setup(t, [CLOUD]);
  for (const model of [...PRESETS, 'auto-sensitive']) assert.equal((await chat(model)).status, 404, model);
  assert.equal(ollama.hits.length, 0);
});

test('the name suffix is enough when Ollama reports no remote fields and /api/show fails', async (t) => {
  const { ollama, chat } = await setup(t, [{ name: 'gpt-oss:120b-cloud', details: {} }], { fake: { showFails: true } });
  assert.equal((await chat('auto-private')).status, 404);
  assert.equal(ollama.hits.length, 0);
});

test('a cloud model works by name, is labelled cloud, and is not called free or local', async (t) => {
  const { ollama, router, chat, admin } = await setup(t, [LOCAL, CLOUD]);
  const res = await chat('kimi-k3:cloud', 'hello');
  assert.equal(res.status, 200);
  assert.equal((await res.json()).message.content, 'echo: hello');
  assert.equal(ollama.hits.at(-1).model, 'kimi-k3:cloud');
  const row = router.receipts.at(-1);
  assert.equal(row.tier, 'cloud');
  assert.equal(row.cost, null, 'the router does not know what it cost');
  await chat('tiny:latest', 'hello');
  assert.equal(router.receipts.at(-1).cost, 0);

  const tags = (await (await fetch(`${router.origin}/api/tags`)).json()).models;
  assert.equal(tags.find((m) => m.name === 'kimi-k3:cloud').onp.tier, 'cloud');
  assert.equal(tags.find((m) => m.name === 'tiny:latest').onp.tier, 'local');
  const listed = (await admin('/router/catalog')).models.find((m) => m.name === 'kimi-k3:cloud');
  assert.equal(listed.tier, 'cloud');
  assert.equal(listed.pool, 'open');
});

test('a sensitive request naming a cloud model is refused before anything is sent', async (t) => {
  const { ollama, chat } = await setup(t, [LOCAL, CLOUD]);
  assert.equal((await chat('kimi-k3:cloud', 'hello', { 'onp-sensitive': '1' })).status, 403);
  assert.equal(ollama.hits.length, 0);
});

test('personal data is masked before a cloud model on every route, and the answer gets the values back', async (t) => {
  const { ollama, router, post } = await setup(t, [LOCAL, CLOUD]);
  const PROMPT = 'Write to jane@example.org';
  const messages = [{ role: 'user', content: PROMPT }];
  const answers = [
    ['/api/chat', { messages, stream: false }, (j) => j.message.content],
    ['/api/generate', { prompt: PROMPT, stream: false }, (j) => j.response],
    ['/v1/chat/completions', { messages }, (j) => j.choices[0].message.content],
  ];
  for (const [path, body, read] of answers) {
    const res = await post(path, { model: 'kimi-k3:cloud', ...body });
    assert.equal(res.status, 200, path);
    assert.equal(res.headers.get('onp-pii-masked'), 'EMAIL=1', path);
    assert.equal(read(await res.json()), `echo: ${PROMPT}`, path);
    assert.ok(!ollama.hits.at(-1).body.includes('jane@example.org'), `${path}: the address did not leave`);
    assert.equal(ollama.hits.at(-1).model, 'kimi-k3:cloud');
    assert.deepEqual(router.receipts.at(-1).pii_masked, { EMAIL: 1 });
  }
  // the same request to a local model is untouched
  const local = await post('/api/chat', { model: 'tiny:latest', messages, stream: false });
  assert.equal(local.headers.get('onp-pii-masked'), null);
  assert.ok(ollama.hits.at(-1).body.includes('jane@example.org'));
  // an image cannot be masked
  const before = ollama.hits.length;
  const image = await post('/api/chat', { model: 'kimi-k3:cloud', messages: [{ role: 'user', content: 'What is this?', images: ['iVBORw0KGgo='] }], stream: false });
  assert.equal(image.status, 403);
  assert.equal(ollama.hits.length, before);
});

test('masking off: a named cloud model gets the native Ollama request, its options included', async (t) => {
  const { ollama, post } = await setup(t, [CLOUD], { maskPii: 'off' });
  const res = await post('/api/chat', { model: 'kimi-k3:cloud', messages: [{ role: 'user', content: 'hi' }], think: true, stream: false });
  assert.equal(res.status, 200);
  assert.equal(ollama.hits.at(-1).path, '/api/chat');
  assert.match(ollama.hits.at(-1).body, /"think":true/);
});

test('masking on, nothing to mask: the native request is kept, unless it holds text the detection did not see', async (t) => {
  const peer = await fakeOllama(t, [CLOUD]);
  const { ollama, router, post } = await setup(t, [CLOUD], { peers: [peer.origin] });
  const ask = (model, messages) => post('/api/chat', { model, messages, think: true, stream: false });
  const res = await ask('kimi-k3:cloud', [{ role: 'user', content: 'hi' }]);
  assert.equal(res.headers.get('onp-pii-masked'), 'none');
  assert.equal(ollama.hits.at(-1).path, '/api/chat');
  assert.match(ollama.hits.at(-1).body, /"think":true/);

  // earlier reasoning is not part of the translated request, so it is left out rather than sent unchecked
  await ask('kimi-k3:cloud', [{ role: 'assistant', content: 'ok', thinking: 'ask jane@example.org' }, { role: 'user', content: 'hi' }]);
  assert.equal(ollama.hits.at(-1).path, '/v1/chat/completions');
  assert.ok(!ollama.hits.at(-1).body.includes('jane@example.org'));

  // on a LAN peer, by its full name: hosted all the same
  await ask(`lan/${router.peers[0].name}/kimi-k3:cloud`, [{ role: 'user', content: 'Write to jane@example.org' }]);
  assert.equal(peer.hits.length, 1);
  assert.ok(!peer.hits[0].body.includes('jane@example.org'));
  assert.equal(router.receipts.at(-1).tier, 'cloud');
});
