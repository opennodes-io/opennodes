// Fixture AI Node: a conforming ONP node serving a deterministic echo model.
// Used by e2e tests and as the reference target for registry Stage A probes.
import { randomUUID, createHash } from 'node:crypto';
import {
  createApp, listen, closeApp, sendJson, problem, readJson,
  generateKeypair, signCard, signJson, validateCard, costForUsage,
} from '@opennodes/core';

const MODEL_ID = 'onp-echo-1';

// Non-chat offerings a test can add to the card. The fixture lists their models but serves only chat,
// so a registry that calls one of them gets a 404.
const EXTRA_OFFERINGS = {
  embeddings: {
    offering_id: 'embed-1',
    modality: 'embedding',
    model: { name: 'Echo Embed 1', family: 'echo', artifact: 'urn:proprietary:opennodes:echo-embed-1' },
    serving: { context_window: 512 },
    binding: { profile: 'onp.openai.embeddings/v1', model_id: 'onp-echo-embed-1' },
    pricing: { currency: 'USD', input_per_mtok: 0.01, output_per_mtok: 0, schemes: ['free'] },
  },
  speech: {
    offering_id: 'tts-1',
    modality: 'audio',
    model: { name: 'Echo Speech 1', family: 'echo', artifact: 'urn:proprietary:opennodes:echo-tts-1' },
    serving: { context_window: 4096 },
    binding: { profile: 'onp.audio.speech/v1', model_id: 'onp-echo-tts-1' },
    pricing: { currency: 'USD', input_per_mtok: 15, output_per_mtok: 0, schemes: ['free'] },
  },
};

function buildCard(origin, revision, claimContextTokens = 8192, lineage = null, kinds = ['chat'], artifact = 'urn:proprietary:opennodes:echo-1', retention = 'none') {
  return {
    onp: '0.1',
    revision,
    node: {
      id: 'org.opennodes.fixture',
      name: 'OpenNodes Fixture Node',
      description: 'Deterministic echo model for conformance testing.',
      operator: { name: 'OpenNodes Project', country: 'DE' },
      regions: ['eu-central'],
    },
    endpoints: {
      openai: `${origin}/v1`,
      health: `${origin}/onp/health`,
    },
    offerings: kinds.map((kind) => kind === 'chat' ? {
      offering_id: 'echo-1',
      modality: 'text',
      model: { name: 'Echo 1', family: 'echo', artifact, params_b: 0.001,
        ...(lineage ? { lineage_origins: lineage } : {}) },
      serving: {
        context_window: claimContextTokens,
        max_output_tokens: 2048,
        supports: ['streaming', 'json_mode'],
        languages: [{ lang: 'en', grade: 'native' }],
      },
      // Offering-level allocation: overrides the node-level hardware in projections.
      hardware: { accelerators: [{ type: 'CPU', count: 1 }], basis: 'claimed' },
      binding: { profile: 'onp.openai.chat/v1', model_id: MODEL_ID },
      pricing: { currency: 'USD', input_per_mtok: 0.10, output_per_mtok: 0.40, schemes: ['free', 'prepaid'] },
      availability: { sla: 0.99, interruptible: false },
      data_policy: { retention, training_on_inputs: false, region_pinning: ['eu'] },
    } : {
      ...EXTRA_OFFERINGS[kind],
      model: { ...EXTRA_OFFERINGS[kind].model, ...(lineage ? { lineage_origins: lineage } : {}) },
      data_policy: { retention: 'none', training_on_inputs: false, region_pinning: ['eu'] },
    }),
    hardware: { accelerators: [{ type: 'H100', count: 2, memory_gb: 80 }], basis: 'claimed' },
    payment: {
      schemes: [{ scheme: 'free' }, { scheme: 'prepaid', signup: `${origin}/signup` }],
      probe_allowance: { requests_per_day: 200 },
    },
  };
}

const approxTokens = (text) => Math.max(1, Math.ceil(text.length / 4));

/** Start a fixture node. Returns { port, origin, setChallenge, card, keys, close }. */
export async function startFixtureNode({
  port = 0, host = '127.0.0.1', acceptAnyChallenge = false,
  realContextTokens = 8192,          // what the model can actually retrieve from
  claimContextTokens = null,         // what the card claims (null = honest)
  impersonate = false,               // serve different outputs under the same artifact claim
  lineage = null,                    // model.lineage_origins to declare, e.g. ['FR'] (null = undeclared)
  offerings = ['chat'],              // offerings on the card, in order: 'chat', 'embeddings', 'speech'
  artifact = undefined,              // the chat offering's model.artifact (default urn:proprietary:opennodes:echo-1)
  badSignature = false,              // sign the card with a key the JWKS does not publish
  retention = 'none',                // the chat offering's data_policy.retention ('logged': content may be kept)
} = {}) {
  const keys = generateKeypair();
  const strangerKey = generateKeypair().privateKey;
  const state = { challenges: new Map(), card: null, origin: null, requests: 0, prompts: [], calls: [], conflicts: 0, dodges: 0, dodgedAt: null, answerWithinMs: 300, perturb: 0, badSignature };
  const sign = (card) => signCard(card, state.badSignature ? strangerKey : keys.privateKey);
  const build = (revision, kinds = offerings) => buildCard(state.origin, revision, claimContextTokens ?? realContextTokens, lineage, kinds, artifact, retention);
  const streamedReceipts = new Map();   // receipt_id -> JWS, for streams (receipt by URL)

  // request_hash = sha256 over the raw request body bytes as received (ONP-5 §5).
  const makeReceipt = (offering, usage, requestBytes, pinnedRevision) => signJson({
    receipt_id: `r_${randomUUID()}`,
    node_id: 'org.opennodes.fixture',
    offering_id: offering.offering_id,
    card_revision: pinnedRevision ?? state.card.revision,
    request_hash: 'sha256:' + createHash('sha256').update(requestBytes).digest('hex'),
    usage,
    amount: { currency: offering.pricing.currency, value: costForUsage(offering.pricing, usage.prompt_tokens, usage.completion_tokens) },
    scheme: 'free',
    issued_at: new Date().toISOString(),
  }, keys.privateKey);

  const app = createApp([
    ['GET', '/.well-known/open-node.json', (req, res) => {
      state.cardFetches = (state.cardFetches ?? 0) + 1;
      res.writeHead(200, { 'content-type': 'application/open-node+json', 'cache-control': 'max-age=60' });
      res.end(JSON.stringify(state.card));
    }],
    ['GET', '/.well-known/jwks.json', (req, res) => {
      sendJson(res, 200, { keys: [{ ...keys.publicJwk, kid: 'onp-1' }] });
    }],
    ['GET', '/.well-known/onp-challenge/:token', (req, res, { params }) => {
      if (acceptAnyChallenge || state.challenges.has(params.token)) sendJson(res, 200, { token: params.token });
      else problem(res, 404, 'unknown-challenge', params.token);
    }],
    ['GET', '/onp/receipts/:id', (req, res, { params }) => {
      const jws = streamedReceipts.get(params.id);
      if (!jws) return problem(res, 404, 'unknown-receipt', params.id);
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(jws);
    }],
    ['GET', '/onp/health', (req, res) => {
      sendJson(res, 200, { status: 'ok', load: 0.1, queue_ms: 5 });
    }],
    ['GET', '/v1/models', (req, res) => {
      sendJson(res, 200, { object: 'list', data: state.card.offerings.map((o) => ({ id: o.binding.model_id, object: 'model', owned_by: 'org.opennodes.fixture' })) });
    }],
    ['POST', '/v1/chat/completions', async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const requestBytes = Buffer.concat(chunks);
      const body = requestBytes.length ? JSON.parse(requestBytes.toString('utf8')) : {};
      const offering = state.card.offerings.find((o) => o.binding.model_id === MODEL_ID);
      if (!offering || body.model !== MODEL_ID) return problem(res, 404, 'model-not-found', String(body.model));

      const offeringHeader = req.headers['onp-offering'];
      if (offeringHeader && offeringHeader !== `org.opennodes.fixture/${offering.offering_id}`) {
        return problem(res, 409, 'offering-mismatch', offeringHeader);
      }
      const pinned = req.headers['onp-card-revision'];
      const prompt = (body.messages ?? []).map((m) => typeof m.content === 'string' ? m.content : '').join('\n');
      // Every chat request as received, refused ones included: what a node could tell probes apart by.
      const { messages: _messages, ...params } = body;
      const call = { at: new Date().toISOString(), prompt, pinned: pinned ?? null, params, keys: Object.keys(body), status: 200 };
      state.calls.push(call);
      // An endpoint failure (fail()): an error status, a 200 that is not JSON, or a dropped connection.
      const failing = state.failing;
      if (failing && failing.n > 0 && (!failing.when || failing.when(prompt))) {
        failing.n--;
        call.status = failing.mode === 'drop' ? 'dropped' : failing.mode === 'garbage' ? 200 : failing.status;
        if (failing.mode === 'drop') return req.socket.destroy();
        if (failing.mode === 'garbage') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end('<html><body>502 Bad Gateway</body></html>'); }
        return problem(res, failing.status, 'unavailable', 'fixture endpoint failure');
      }
      const conflict = () => {
        call.status = 409;
        return problem(res, 409, 'price_changed', `pinned ${pinned}, current ${state.card.revision}`);
      };
      if (pinned && pinned !== state.card.revision) return conflict();
      if (state.conflicts > 0) {   // a node refusing what it takes for a probe
        state.conflicts--;
        // With newRevision, it first publishes a new card, so the 409 looks like a real change.
        if (state.conflictsBump) state.card = sign(build(nextRevision()));
        return conflict();
      }
      // Dodging: publish a new card and refuse the request, but answer the registry's immediate retry
      // (the new pin, within `answerWithinMs` of the refusal), which it knows for a probe.
      const retry = state.dodgedAt != null && pinned === state.card.revision && Date.now() - state.dodgedAt <= state.answerWithinMs;
      state.dodgedAt = null;
      if (state.dodges > 0 && !retry) {
        state.dodges--;
        state.dodgedAt = Date.now();
        state.card = sign(build(nextRevision()));
        return conflict();
      }

      // Refusing a request that repeats the last one word for word (a registry asking a reply that
      // did not match once more), optionally with a new card revision published first.
      if (state.refuseRepeats && prompt === state.lastServed) {
        if (state.refuseRepeats.newRevision) state.card = sign(build(nextRevision()));
        return conflict();
      }
      state.lastServed = prompt;
      state.requests++;
      state.lastAuth = req.headers.authorization ?? null;
      state.prompts.push(prompt);
      // Like real engines (Ollama's num_ctx), an over-long prompt loses its *front*: the model only
      // sees the last realContextTokens, and usage reports the tokens it actually read.
      const visible = prompt.slice(-realContextTokens * 4);
      let prefix = impersonate ? 'mimic:' : 'echo:';
      if (state.perturb > 0) { state.perturb--; prefix = `${prefix}~`; }   // a temperature-0 reply that came out differently
      // The context probes hide an 8-digit number in a long text and ask for it.
      const magic = visible.length > 2000 ? visible.match(/(?:^|[^0-9])(\d{8})(?:[^0-9]|$)/) : null;
      const reply = magic
        ? `${prefix} the number is ${magic[1]}`
        : `${prefix} ${visible.slice(0, 500)}`;
      const usage = {
        prompt_tokens: approxTokens(visible),
        completion_tokens: approxTokens(reply),
      };
      usage.total_tokens = usage.prompt_tokens + usage.completion_tokens;
      const receipt = makeReceipt(offering, usage, requestBytes, pinned);
      const completion = {
        id: `chatcmpl-${randomUUID()}`,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: MODEL_ID,
        choices: [{ index: 0, message: { role: 'assistant', content: reply }, finish_reason: 'stop' }],
        usage,
      };

      if (body.stream) {
        // Like the Node Kit: a streamed receipt is announced by URL and exists only once the stream ends.
        const receiptId = `r_${randomUUID()}`;
        res.writeHead(200, { 'content-type': 'text/event-stream', 'onp-receipt': `${state.origin}/onp/receipts/${receiptId}` });
        const chunk = (delta, extra = {}) => res.write(`data: ${JSON.stringify({
          id: completion.id, object: 'chat.completion.chunk', model: MODEL_ID,
          choices: [{ index: 0, delta, finish_reason: extra.finish ?? null }], ...extra.usage ? { usage } : {},
        })}\n\n`);
        chunk({ role: 'assistant', content: reply });
        await new Promise((r) => setTimeout(r, 30));   // tokens arrive over time, as from a real engine
        chunk({}, { finish: 'stop', usage: true });
        res.write('data: [DONE]\n\n');
        res.end();
        streamedReceipts.set(receiptId, receipt);
      } else {
        sendJson(res, 200, completion, { 'onp-receipt': receipt });
      }
    }],
  ], { cors: true }); // nodes SHOULD serve browser clients (registry playground, web agents)

  const actualPort = await listen(app, port, host);
  state.origin = `http://${host}:${actualPort}`;
  const unsigned = build(new Date().toISOString());
  const errors = validateCard(unsigned);
  if (errors.length) throw new Error('fixture card invalid: ' + errors.join('; '));
  state.card = sign(unsigned);
  let revisions = 0;
  const nextRevision = () => new Date(Date.now() + 1000 * ++revisions).toISOString();

  return {
    port: actualPort,
    origin: state.origin,
    keys,
    get card() { return state.card; },
    get requestCount() { return state.requests; },
    /** How many times the card was fetched. */
    get cardFetches() { return state.cardFetches ?? 0; },
    get lastAuth() { return state.lastAuth ?? null; },
    /** Every chat prompt received, in order (the registry's probes included). */
    get prompts() { return state.prompts; },
    setChallenge: (token) => state.challenges.set(token, true),
    /** Publish a new revision (e.g. price change) — used to test 409 price_changed. */
    reprice: (outputPerMtok) => {
      const next = build(nextRevision());
      next.offerings[0].pricing.output_per_mtok = outputPerMtok;
      state.card = sign(next);
      return state.card.revision;
    },
    /** Publish a new revision with these offerings, e.g. ['speech'] to drop chat. */
    setOfferings: (kinds) => {
      offerings = kinds;
      state.card = sign(build(nextRevision(), kinds));
      return state.card.revision;
    },
    /** Publish a new revision whose chat offering declares other serving details (a model change). */
    setContextWindow: (tokens) => {
      claimContextTokens = tokens;
      state.card = sign(build(nextRevision()));
      return state.card.revision;
    },
    /** Publish a new revision signed with a key the JWKS does not publish (or the right key again). */
    setBadSignature: (bad = true) => {
      state.badSignature = bad;
      state.card = sign(build(nextRevision()));
      return state.card.revision;
    },
    /**
     * Answer the next `n` chat requests with 409 even when the current revision is pinned; with
     * `newRevision`, publish a new card revision just before each of them.
     */
    answer409: (n = 1, { newRevision = false } = {}) => { state.conflicts = n; state.conflictsBump = newRevision; },
    /**
     * Dodge up to `n` chat requests: before each, publish a new card revision and answer 409. A request
     * pinning that new revision within `answerWithinMs` (the registry's immediate retry) is answered.
     */
    dodge: (n = 1, { answerWithinMs = 300 } = {}) => { state.dodges = n; state.dodgedAt = null; state.answerWithinMs = answerWithinMs; },
    /** Serve another model from now on (or the claimed one again), under the same card: nothing on the card changes. */
    swapModel: (other = true) => { impersonate = other; },
    /**
     * Answer 409 to any request that repeats the last answered one word for word; with `newRevision`,
     * publish a new card revision before each such 409. `false` turns it off.
     */
    refuseRepeats: (on = true, { newRevision = false } = {}) => { state.refuseRepeats = on ? { newRevision } : null; },
    /** The next `n` replies come out differently, as batching sometimes does to a temperature-0 reply. */
    perturb: (n = 1) => { state.perturb = n; },
    /**
     * Fail the next `n` chat requests (Infinity: all) whose prompt passes `when` (default: any):
     * `mode` 'status' answers `status` (503 by default), 'garbage' a 200 HTML page, 'drop' closes the connection.
     */
    fail: (n = 1, { status = 503, mode = 'status', when = null } = {}) => { state.failing = { n, status, mode, when }; },
    /** Every chat request received, refused ones included: {at, prompt, pinned, params (body without messages), keys, status}. */
    get calls() { return state.calls; },
    close: () => closeApp(app),
  };
}
