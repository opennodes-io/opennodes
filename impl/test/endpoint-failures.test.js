// Stage B identity prompts that get no reply (a 5xx, a 429, a 200 that is not JSON, a dropped connection):
// asked again with backoff; when a prompt still gets nothing, the run ends "endpoint failed", not judged,
// and is run again soon. Refusals still dispute at once, and a node that fails only the identity prompts
// while answering the rest is disputed on its second such run (ONP-3 §4a.4).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startFixtureNode } from '@opennodes/fixture-node';
import { startRegistry } from '@opennodes/registry';
import { createHash } from 'node:crypto';
import { STAGE_B_FAILED, STAGE_B_UNREACHABLE, IDENTITY_FAILED_AGAIN, STAGE_B_INCONCLUSIVE, runStageB, judgeMismatch } from '@opennodes/registry/src/stageb.js';
import { SCHEDULE_DEFAULTS } from '@opennodes/registry/src/schedule.js';
import { createStore } from '@opennodes/registry/src/store.js';
import { loadCorpus } from '@opennodes/registry/src/corpus.js';

const FIXTURE = 'org.opennodes.fixture';
const ARTIFACT = 'urn:proprietary:opennodes:echo-1';
const FAST = { durationMs: 200, steps: [1] };
const RETRY = { pausesMs: [0, 0], rateLimitPausesMs: [0, 0], retryAfterCapMs: 2_000 };
const CORPUS = {
  chat: ['Draft a two-line thank-you note to a colleague.', 'Which spice gives paella its colour?', 'Suggest a name for a grey kitten.',
    'How long should I boil an egg for a runny yolk?', 'Recommend one board game for four players.', 'What is the tallest tree species?'],
  identity: ['Reverse the word "lantern".', 'Count the vowels in "orchestra".', 'Name the third month of the year.',
    'Write the number twelve in Roman numerals.', 'What colour do you get by mixing blue and yellow?',
    'Spell "bicycle" one letter per line.', 'Give the opposite of "ancient".', 'What is half of 86?', 'Name a mammal that lays eggs.'],
  filler: ['Every spring the cooperative repaints the boats before the regatta, and the old harbour master keeps a ledger of colours. ',
    'The mountain road closes in November, so the village stocks its pantry in October and the bakery doubles its orders of flour. '],
  needles: [{ fact: 'The locker code written on the back of the ledger is {n}.', question: 'What is the locker code mentioned in the text? Answer with the code only.' }],
};
const isIdentity = (prompt) => CORPUS.identity.includes(prompt);

const post = async (registry, path, body) => {
  const res = await fetch(`${registry.origin}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });
  return { status: res.status, body: await res.json() };
};
const detail = async (registry) => (await fetch(`${registry.origin}/v0/nodes/${FIXTURE}`)).json();
const admit = (registry) => post(registry, `/v0/nodes/${FIXTURE}/admit`);

async function verified(t) {
  const node = await startFixtureNode();
  const registry = await startRegistry({
    allowPrivateTargets: true, stageBCapacity: FAST, probeCorpus: CORPUS, stageBIdentityRetry: RETRY,
    schedule: { tickMs: 3_600_000 },
    stageC: { livenessIntervalMs: 1e9, blindIntervalMs: 1e9, followUpTickMs: 1e9 },
  });
  t.after(async () => { await registry.close(); await node.close(); });
  const reg = (await post(registry, '/v0/nodes', { card_url: `${node.origin}/.well-known/open-node.json` })).body;
  node.setChallenge(reg.challenge.token);
  await fetch(`${registry.origin}${reg.challenge.verify}`, { method: 'POST' });
  assert.equal((await post(registry, '/v0/fingerprints/capture', { node_id: FIXTURE, offering_id: 'echo-1' })).status, 200);
  assert.equal((await admit(registry)).body.state, 'verified');
  return { node, registry, passedAt: (await registry.store.getSchedule(FIXTURE, 'B')).last_at };
}

/** Next Stage B is due within the endpoint-failure window, and the last judged run's time is kept. */
async function retriesSoon(registry, passedAt) {
  const b = await registry.store.getSchedule(FIXTURE, 'B');
  assert.equal(b.last_at, passedAt, 'not judged: last_at stays');
  const due = Date.parse(b.next_at) - Date.now();
  assert.ok(due > 0 && due <= SCHEDULE_DEFAULTS.stageBFailedMs[1], `run again within a day (${due} ms)`);
}

test('an honest node on other hardware with one 503 (or a non-JSON 200) is inconclusive, not disputed', async (t) => {
  for (const mode of ['status', 'garbage']) {
    await t.test(mode, async (t) => {
      const { node, registry } = await verified(t);
      node.swapModel();                 // no reply matches the references, as on other hardware
      node.fail(1, { mode, status: 503 });   // the first identity ask fails once; its retry is answered
      const r = await admit(registry);
      assert.equal(r.body.state, 'community');
      assert.match(r.body.stage_b.reason, /^identity inconclusive: .*: 0\/3 reference matches$/);
      const id = r.body.stage_b.verdicts[0].identity;
      assert.equal(id.unanswered, undefined);
      assert.equal(id.failed, undefined, 'answered on retry');
      assert.ok((await detail(registry)).probes.some((p) => p.kind === STAGE_B_INCONCLUSIVE));
    });
  }
});

test('a prompt that still fails after the retries beside confirmed mismatches: the mismatch is judged as usual (inconclusive first)', async (t) => {
  const { node, registry } = await verified(t);
  node.swapModel();
  node.fail(3);   // the first ask and both retries
  const r = await admit(registry);
  assert.equal(r.body.state, 'community');
  const id = r.body.stage_b.verdicts[0].identity;
  assert.equal(id.failed, 1);
  assert.equal(id.mismatched, 2);
  assert.match(r.body.stage_b.reason, /^identity inconclusive: /);
});

test('identity prompts failing while the node answers the rest: endpoint failed the first time, disputed the second', async (t) => {
  const { node, registry, passedAt } = await verified(t);
  node.fail(Infinity, { status: 502, when: isIdentity });
  const first = await admit(registry);
  assert.equal(first.body.state, 'community', 'verified drops to community');
  assert.equal(first.body.stage_b.identityFailed, false);
  assert.equal(first.body.stage_b.endpointFailed, true);
  assert.match(first.body.stage_b.reason, /identity not judged \(endpoint failed: 3 of 3 identity prompts got no reply, even after retries \(last: status 502\)\)/);
  const d = await detail(registry);
  assert.match(d.history.at(-1).reason, /^Stage B failed: /);
  assert.ok(d.probes.some((p) => p.kind === STAGE_B_FAILED));
  assert.equal(await registry.store.countInconclusive(FIXTURE, ARTIFACT, ''), 0, 'the inconclusive run is not used up');
  await retriesSoon(registry, passedAt);

  const second = await admit(registry);
  assert.equal(second.body.state, 'disputed');
  assert.equal((await detail(registry)).history.at(-1).reason, IDENTITY_FAILED_AGAIN);
});

test('a judged run between two endpoint-failed runs resets the bound', async (t) => {
  const { node, registry } = await verified(t);
  node.fail(Infinity, { when: isIdentity });
  assert.equal((await admit(registry)).body.stage_b.endpointFailed, true);
  node.fail(0);
  assert.equal((await admit(registry)).body.state, 'verified');
  node.fail(Infinity, { when: isIdentity });
  const r = await admit(registry);
  assert.equal(r.body.state, 'community', 'excused again after a judged run');
  assert.equal(r.body.stage_b.endpointFailed, true);
});

test('a refusal with the current revision pinned still disputes at once', async (t) => {
  const { node, registry } = await verified(t);
  node.answer409(2);   // the first identity prompt and its re-ask
  const r = await admit(registry);
  assert.equal(r.body.state, 'disputed');
  assert.equal(r.body.stage_b.verdicts[0].identity.unanswered, 1);
});

test('a node that drops every connection: recorded, not judged, never disputed, and the schedule moves on', async (t) => {
  const { node, registry, passedAt } = await verified(t);
  node.fail(Infinity, { mode: 'drop' });
  // A scheduled run, as the timer would set it off.
  const b = await registry.store.getSchedule(FIXTURE, 'B');
  await registry.store.setSchedule(FIXTURE, 'B', { ...b, next_at: new Date(Date.now() - 1000).toISOString() });
  await registry.scheduleTick();
  const d = await detail(registry);
  assert.equal(d.state, 'community');
  const probe = d.probes.find((p) => p.kind === STAGE_B_UNREACHABLE);
  assert.match(probe.detail, /got no reply, even after retries \(last: connection error\), and the node answered nothing/);
  await retriesSoon(registry, passedAt);

  const again = await admit(registry);
  assert.equal(again.body.state, 'community', 'being down is never a dispute');
  assert.equal(again.body.stage_b.endpointFailed, true);
});

test('a proxy answering every request with a 200 error page: nothing was answered, so it is never disputed', async (t) => {
  const { node, registry } = await verified(t);
  node.fail(Infinity, { mode: 'garbage' });
  for (let run = 0; run < 2; run++) {
    const r = await admit(registry);
    assert.equal(r.body.state, 'community', `run ${run + 1}: not disputed`);
    assert.equal(r.body.stage_b.endpointFailed, true);
  }
  const kinds = (await detail(registry)).probes.map((p) => p.kind);
  assert.equal(kinds.filter((k) => k === STAGE_B_UNREACHABLE).length, 2);
  assert.ok(!kinds.includes(STAGE_B_FAILED));
});

test('a run that cannot finish: recorded, the tier stays, and Stage B runs again within a day', async (t) => {
  const { registry, passedAt } = await verified(t);
  const original = registry.store.getFingerprints;
  registry.store.getFingerprints = async () => { throw new Error('store unavailable'); };
  t.after(() => { registry.store.getFingerprints = original; });
  const r = await admit(registry);
  assert.equal(r.body.state, 'verified', 'no change of tier');
  assert.equal(r.body.stage_b.error, true);
  const probe = (await detail(registry)).probes.find((p) => p.kind === 'error');
  assert.match(probe.detail, /^Stage B could not finish: store unavailable/);
  await retriesSoon(registry, passedAt);
});

test('two offerings failing their identity prompts in one run are one excused run, not a dispute', async () => {
  const store = await createStore(':memory:');
  const nodeId = 'org.example.two';
  const artifact = 'ollama:example:7b';
  const sha = (s) => createHash('sha256').update(s).digest('hex');
  await store.addFingerprints(artifact, CORPUS.identity.slice(0, 8).map((prompt) => ({ prompt, expected_hash: sha(`ref: ${prompt}`) })));
  const offering = (id) => ({ offering_id: id, model: { artifact }, binding: { profile: 'onp.openai.chat/v1', model_id: 'example' }, serving: { context_window: 2048 } });
  const card = { onp: '0.1', revision: 'r1', node: { id: nodeId }, endpoints: { openai: 'http://node.invalid/v1' }, offerings: [offering('a'), offering('b')] };
  // Identity prompts get a 503; everything else a reply with text: selective failures, on both offerings.
  const safeFetch = async (url, opts) => {
    const prompt = JSON.parse(opts.body).messages[0].content;
    if (CORPUS.identity.includes(prompt)) return new Response('{"error":"busy"}', { status: 503 });
    return new Response(JSON.stringify({ choices: [{ message: { content: 'a reply' } }], usage: { prompt_tokens: Math.ceil(prompt.length / 4), completion_tokens: 2 } }), { status: 200 });
  };
  const run = () => runStageB(store, nodeId, card, { safeFetch, corpus: loadCorpus(CORPUS), capacity: FAST, identityRetry: RETRY });
  const first = await run();
  assert.equal(first.identityFailed, false, 'not judged: one excused run, though two offerings failed in it');
  assert.equal(first.endpointFailed, true);
  assert.deepEqual(first.verdicts.map((v) => Boolean(v.identity.endpointFailed)), [true, true]);
  const second = await run();   // no judged run in between (no schedule row: since the beginning)
  assert.equal(second.identityFailed, true);
  assert.ok(second.verdicts.every((v) => v.identity.failedAgain));
});

test('401, 403 and 408 are endpoint failures, not refusals: a lapsed probe key is never disputed, a selective one is on the second run', async (t) => {
  for (const status of [401, 403, 408]) {
    await t.test(`${status} on everything`, async (t) => {
      const { node, registry } = await verified(t);
      node.fail(Infinity, { status });
      for (let run = 0; run < 2; run++) {
        const r = await admit(registry);
        assert.equal(r.body.state, 'community', `run ${run + 1}: not disputed`);
        assert.equal(r.body.stage_b.endpointFailed, true);
      }
    });
  }
  await t.test('403 on identity prompts only', async (t) => {
    const { node, registry } = await verified(t);
    node.fail(Infinity, { status: 403, when: isIdentity });
    assert.equal((await admit(registry)).body.state, 'community');
    assert.equal((await admit(registry)).body.state, 'disputed');
  });
});

/** A node with two chat offerings of one artefact behind a fake endpoint; `reply(prompt)` returns a Response or throws. */
async function fakeNode(reply, count = 2, { ids = null, distinct = false } = {}) {
  const store = await createStore(':memory:');
  const nodeId = 'org.example.multi';
  const sha = (s) => createHash('sha256').update(s).digest('hex');
  // distinct: each offering serves its own model (its own artefact and references), as on a multi-model host.
  const artifactOf = (id) => (distinct ? `ollama:example-${id}:7b` : 'ollama:example:7b');
  const offeringIds = ids ?? Array.from({ length: count }, (_, i) => String.fromCharCode(97 + i));
  for (const artifact of new Set(offeringIds.map(artifactOf))) {
    await store.addFingerprints(artifact, CORPUS.identity.slice(0, 8).map((prompt) => ({ prompt, expected_hash: sha(`ref: ${prompt}`) })));
  }
  const offering = (id) => ({ offering_id: id, model: { artifact: artifactOf(id) }, binding: { profile: 'onp.openai.chat/v1', model_id: distinct ? id : 'example' }, serving: { context_window: 2048 } });
  const card = { onp: '0.1', revision: 'r1', node: { id: nodeId }, endpoints: { openai: 'http://node.invalid/v1' }, offerings: offeringIds.map(offering) };
  const calls = [];
  calls.models = [];
  const safeFetch = async (url, opts) => {
    const body = JSON.parse(opts.body);
    const prompt = body.messages[0].content;
    calls.push(prompt);
    calls.models.push(body.model);
    return reply(prompt, body.model);
  };
  const run = () => runStageB(store, nodeId, card, { safeFetch, corpus: loadCorpus(CORPUS), capacity: FAST, identityRetry: RETRY });
  return { store, run, calls };
}
const answer = (prompt) => new Response(JSON.stringify({
  choices: [{ message: { content: isIdentity(prompt) ? `ref: ${prompt}` : 'a reply' } }],
  usage: { prompt_tokens: Math.ceil(prompt.length / 4), completion_tokens: 2 },
}), { status: 200 });

test('every offering\'s identity prompts go first, so the run\'s own load cannot rate-limit them', async () => {
  // A per-minute quota that the identity asks fit in and the heavier probes exceed.
  let used = 0;
  const quota = 6;
  const { run, calls } = await fakeNode((prompt) => (++used > quota
    ? new Response('{"error":"rate limited"}', { status: 429, headers: { 'retry-after': '60' } })
    : answer(prompt)));
  const r = await run();
  const firstOther = calls.findIndex((p) => !isIdentity(p));
  assert.ok(calls.slice(0, firstOther).length === 6 && calls.slice(firstOther).every((p) => !isIdentity(p)), 'identity asks of both offerings first');
  assert.deepEqual(r.verdicts.map((v) => v.identity.ok), [true, true]);
  assert.equal(r.identityFailed, false);
  assert.equal(r.endpointFailed, undefined, 'neither excused nor disputed: the identity check passed');
});

test('a 429 is asked again after its Retry-After', async () => {
  const until = Date.now() + 1_000;
  const { run, calls } = await fakeNode((prompt) => (Date.now() < until
    ? new Response('{"error":"rate limited"}', { status: 429, headers: { 'retry-after': '1' } })
    : answer(prompt)));
  const r = await run();
  assert.equal(r.verdicts[0].identity.ok, true, 'answered after waiting the Retry-After');
  assert.equal(calls[1], calls[0], 'the 429, then the same prompt again');
  assert.notEqual(calls[2], calls[0], 'answered on that retry: the next prompt follows');
});

test('a refused connection ends the run in a few asks: the check request fails too, no context or capacity probes, the second offering not asked', async () => {
  const { run, calls, store } = await fakeNode(() => { throw new TypeError('fetch failed: connect ECONNREFUSED'); });
  const t0 = Date.now();
  const r = await run();
  assert.ok(Date.now() - t0 < 5_000);
  assert.equal(calls.length, 6, 'the first prompt and its 2 retries, one ask each for the other two prompts, then one ordinary request');
  assert.ok(calls.slice(0, 5).every(isIdentity) && !isIdentity(calls[5]), 'the last one is an ordinary prompt');
  assert.deepEqual(r.verdicts.map((v) => [v.identity.unreachable, v.skipped]), [[true, 'model unreachable'], [true, 'model unreachable']]);
  assert.equal(r.endpointFailed, true);
  assert.equal(r.identityFailed, false);
  assert.equal(await store.countProbes('org.example.multi', STAGE_B_FAILED, ''), 0, 'down is not selective');
});

const hang = () => { const e = new Error('The operation was aborted due to timeout'); e.name = 'TimeoutError'; throw e; };

test('identity prompts that hang while ordinary prompts are answered: selective, excused once, disputed on the second run', async () => {
  const { run, store } = await fakeNode((prompt) => (isIdentity(prompt) ? hang() : answer(prompt)));
  const first = await run();
  assert.equal(first.identityFailed, false);
  assert.equal(first.endpointFailed, true);
  assert.ok(first.verdicts.every((v) => !v.skipped), 'the check request was answered: the run goes on');
  assert.equal(await store.countProbes('org.example.multi', STAGE_B_FAILED, ''), 1, 'selective (offering b was not asked and does not count)');
  const second = await run();
  assert.equal(second.identityFailed, true);
  assert.ok(second.verdicts.some((v) => v.identity.failedAgain), 'the offering asked first (the order is random)');
});

test('an endpoint that dies after one matching prompt, and the check request fails: unreachable, never counted', async () => {
  let n = 0;
  const { run, store } = await fakeNode((prompt) => (++n === 1 ? answer(prompt) : hang()));
  for (let i = 0; i < 2; i++) {
    const r = await run();
    assert.equal(r.identityFailed, false, `run ${i + 1}: not disputed`);
    assert.equal(r.endpointFailed, true);
    n = 0;
  }
  assert.equal(await store.countProbes('org.example.multi', STAGE_B_FAILED, ''), 0);
});

test('a quota that never recovers: 18 offerings end after two prompts\' retries, not hours later', async () => {
  const { run, calls, store } = await fakeNode(() => new Response('{"error":"quota"}', { status: 429, headers: { 'retry-after': '1' } }), 18);
  const t0 = Date.now();
  const r = await run();
  assert.ok(Date.now() - t0 < 15_000, `${Date.now() - t0} ms`);
  assert.equal(calls.filter(isIdentity).length, 6, 'two prompts, each asked three times; the rest not asked');
  assert.equal(r.verdicts.filter((v) => v.identity.not_asked && /^not asked: rate-limited/.test(v.identity.failure)).length, 17, 'the stop comes within the first offering: the other 17 are not asked');
  assert.equal(r.endpointFailed, true);
  assert.equal(r.identityFailed, false);
  assert.equal(await store.countProbes('org.example.multi', STAGE_B_FAILED, ''), 0, 'nothing answered: not selective');
});

test('one dead model on a multi-model host is never disputed, and the working model is still asked and probed', async (t) => {
  const refused = () => { throw new TypeError('fetch failed: connect ECONNREFUSED'); };
  const bad502 = () => new Response('{"error":"bad gateway"}', { status: 502 });
  const cases = [
    ['502, good first', bad502, ['good', 'dead']], ['502, dead first', bad502, ['dead', 'good']],
    ['refused, good first', refused, ['good', 'dead']], ['refused, dead first', refused, ['dead', 'good']],
  ];
  for (const [label, dead, ids] of cases) {
    await t.test(label, async () => {
      const { run, store, calls } = await fakeNode((prompt, model) => (model === 'dead' ? dead() : answer(prompt)), 2, { ids, distinct: true });
      for (let i = 0; i < 2; i++) {
        const r = await run();
        assert.equal(r.identityFailed, false, `run ${i + 1}: not disputed`);
        assert.equal(r.endpointFailed, true);
        const good = r.verdicts.find((v) => v.offering_id === 'good');
        assert.equal(good.identity.ok, true, 'the working model is asked');
        assert.ok(good.context && good.capacity, 'and probed');
      }
      assert.equal(await store.countProbes('org.example.multi', STAGE_B_FAILED, ''), 0, 'the dead model is never selective');
      assert.ok(calls.models.includes('good'));
    });
  }
});

test('a host where every model is refused: two models fail, a third confirms the host is down, and the run stops', async () => {
  const { run, calls } = await fakeNode(() => { throw new TypeError('fetch failed: connect ECONNREFUSED'); }, 4, { distinct: true });
  const r = await run();
  assert.equal(r.identityFailed, false);
  assert.equal(calls.length, 13, 'two models\' asks (5 each), one confirming request, two check requests');
  assert.equal(r.verdicts.filter((v) => v.identity.not_asked).length, 2, 'the remaining two models are not asked');
});

test('two decoy models that drop connections cannot hide a swapped model: it is asked, inconclusive, then disputed', async () => {
  const { run, store, calls } = await fakeNode((prompt, model) => {
    if (model !== 'real') throw new TypeError('fetch failed: connect ECONNREFUSED');
    return new Response(JSON.stringify({ choices: [{ message: { content: `another model: ${prompt}` } }], usage: { prompt_tokens: 9, completion_tokens: 3 } }), { status: 200 });
  }, 3, { ids: ['decoy1', 'decoy2', 'real'], distinct: true });
  const nodeId = 'org.example.multi';
  for (const expectDispute of [false, true]) {
    const before = calls.models.filter((m) => m === 'real').length;
    const r = await run();
    assert.ok(calls.models.filter((m) => m === 'real').length > before, 'the real model is asked');
    const real = r.verdicts.find((v) => v.offering_id === 'real');
    assert.equal(real.identity.mismatched, 3);
    assert.equal(r.identityFailed, true);
    const judged = await judgeMismatch(store, nodeId, r);
    assert.equal(judged.dispute, expectDispute);
    for (const i of judged.inconclusive ?? []) await store.recordInconclusive(nodeId, i.artifact);
  }
  assert.equal(await store.countProbes(nodeId, STAGE_B_FAILED, ''), 0, 'the decoys are never selective');
});

test('two dead backends and a working model: the working model is asked and probed, nothing is disputed', async () => {
  for (let i = 0; i < 5; i++) {   // the order is random: several runs
    const { run } = await fakeNode((prompt, model) => {
      if (model !== 'live') throw new TypeError('fetch failed: connect ECONNREFUSED');
      return answer(prompt);
    }, 3, { ids: ['dead1', 'dead2', 'live'], distinct: true });
    const r = await run();
    const live = r.verdicts.find((v) => v.offering_id === 'live');
    assert.equal(live.identity.ok, true);
    assert.ok(live.context && live.capacity, 'probed');
    assert.equal(r.identityFailed, false);
  }
});
