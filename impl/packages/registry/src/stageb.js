// Stage B admission probes (DS-ADM-02..04): identity fingerprinting, context
// verification with capping, capacity ramp with measured-over-claimed metrics.
// Every prompt comes from the registry's probe corpus (corpus.js), never from text in this file.
import { createHash } from 'node:crypto';
import { fetchJsonCapped } from './safefetch.js';
import { testable, untestedOfferings, NO_TESTED_OFFERINGS } from './probes.js';
import { loadCorpus, sample, IDENTITY_CAPTURE, IDENTITY_SAMPLE } from './corpus.js';
import { vendorClaim, vendorTable } from './vendors.js';

const sha256 = (s) => createHash('sha256').update(s).digest('hex');
const DEV_CORPUS = loadCorpus(null);

/** Context probe sizes, as fractions of the claimed window (DS-ADM-03). */
export const CONTEXT_FRACTIONS = [0.25, 0.5, 0.9];
/** Capacity ramp (DS-ADM-04): parallel requests per step; one batch per step, all within one time budget. */
export const CAPACITY_RAMP = { steps: [1, 4, 8], durationMs: 3000 };
export { IDENTITY_CAPTURE, IDENTITY_SAMPLE };

/** Why Stage B refuses `verified` without a signed card (ONP-2 §8). */
export const UNSIGNED_CARD = 'card signature not verified: a card must be signed for the verified tier (ONP-2 §8)';
/** Why an offering's identity could not be checked: nothing to compare against. */
export const NO_REFERENCE = 'no identity reference for this artefact';
/** Why a card-only listing that passes Stage B stays at community (ONP-3 §4, §4a). */
export const CUSTOMER_ACCESS_NEEDED = 'card-only listing: its probes carry the operator\'s own probe key, so verified needs probes sent with access the registry bought as a customer (ONP-3 §4)';
/**
 * Output cap of an identity request: reference capture, Stage B and the blind identity check. Every
 * Stage C blind invocation is sent with it too (and at temperature 0), so the ones carrying an
 * identity prompt look like the rest.
 */
export const IDENTITY_MAX_TOKENS = 64;

/**
 * One chat completion at temperature 0, the request every identity comparison is made with
 * (Stage C blind invocations use it as well). Body keys in this order, every time.
 */
export async function chatOnce(safeFetch, card, offering, content, maxTokens = IDENTITY_MAX_TOKENS, timeoutMs = 60_000) {
  const t0 = performance.now();
  const { status, body, headers } = await fetchJsonCapped(safeFetch, `${card.endpoints.openai}/chat/completions`, {
    method: 'POST',
    // A reference capture from an endpoint that is not a node (no card) sends no ONP headers.
    headers: card.node ? {
      'content-type': 'application/json',
      'onp-offering': `${card.node.id}/${offering.offering_id}`,
      'onp-card-revision': card.revision,
    } : { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: offering.binding.model_id,
      messages: [{ role: 'user', content }],
      temperature: 0,
      max_tokens: maxTokens,
    }),
  }, timeoutMs);
  return {
    status,
    text: body?.choices?.[0]?.message?.content ?? null,
    usage: body?.usage ?? null,
    latencyMs: performance.now() - t0,
    // A 429's or 503's Retry-After (seconds, or an HTTP date), for the identity retries.
    retryAfter: headers?.get?.('retry-after') ?? null,
  };
}

/**
 * Capture reference fingerprints for an artifact from a TRUSTED deployment (run by the registry
 * operator against a known-good serving of the weights). `prompts` come from the private corpus.
 */
export async function captureFingerprints(safeFetch, card, offering, prompts = DEV_CORPUS.identityPrompts(IDENTITY_CAPTURE)) {
  const refs = [];
  for (const prompt of prompts) {
    const { status, text } = await chatOnce(safeFetch, card, offering, prompt);
    if (status !== 200 || text === null) throw new Error(`reference capture failed: status ${status}`);
    refs.push({ prompt, expected_hash: sha256(text) });
  }
  return refs;
}

/**
 * A confirmed identity mismatch in Stage B, judged (ONP-3 §4a.4, first mismatch): `dispute`, or
 * `inconclusive` for the node's first mismatch on an artefact since that artefact's references
 * were last captured, whether or not any reference matched. Only hashes are stored, so a different
 * model cannot be told from the same weights on other hardware, engine version or kernels, and a
 * long-enough reply on other hardware can diverge on every prompt. A model swap gains one
 * inconclusive run per artefact and capture at most, and gets no `verified` from it. Disputes at
 * once: any non-matching prompt that went unanswered on either ask (a refusal or failed reply, so
 * M4's rule that a refusal counts as a non-match keeps its force). Card revisions do not reset the
 * count; only a new capture does. A prompt that got no reply even after the retries (an endpoint
 * failure) is neither: a run with only such prompts failing is not judged (endpointFailedOf), and
 * with a confirmed mismatch beside them the mismatch is judged as usual.
 * Returns {dispute: true, why} or {dispute: false, inconclusive: [{offering_id, artifact, matches, total}]}.
 */
/** Whether a verdict's identity check failed on evidence: not unverified (nothing to compare) and not endpoint-failed. */
const identityMismatch = (v) => Boolean(v.identity) && !v.identity.ok && !v.identity.unverified && !v.identity.endpointFailed;

export async function judgeMismatch(store, nodeId, stageB) {
  const failed = (stageB.verdicts ?? []).filter(identityMismatch);
  const inconclusive = [];
  for (const v of failed) {
    const id = v.identity;
    const artifact = v.artifact;
    if (id.failedAgain) return { dispute: true, why: IDENTITY_FAILED_AGAIN };
    if (!artifact) return { dispute: true, why: IDENTITY_MISMATCH };
    if (id.unanswered || id.moved) return { dispute: true, why: IDENTITY_MISMATCH };
    const since = await store.lastCaptureAt(artifact);
    if (await store.countInconclusive(nodeId, artifact, since) > 0) {
      return { dispute: true, why: IDENTITY_MISMATCH };
    }
    inconclusive.push({ offering_id: v.offering_id, artifact, matches: id.matches, total: id.total });
  }
  return inconclusive.length ? { dispute: false, inconclusive } : { dispute: true, why: IDENTITY_MISMATCH };
}

/** The transition reason of a Stage B dispute (the identity probe record says how many references matched). */
export const IDENTITY_MISMATCH = 'Stage B identity fingerprint mismatch';
/** Probe record of a Stage B run that ended identity inconclusive. */
export const STAGE_B_INCONCLUSIVE = 'identity-inconclusive';

/** Whether a reply's text is the reference's: the exact-output comparison of ONP-3 §4a.4. */
export const matchesReference = (text, ref) => typeof text === 'string' && sha256(text) === ref.expected_hash;

/**
 * Asking an identity prompt again after an endpoint failure (a 5xx, a 429, a 401, 403 or 408, a 200
 * without a reply text, a timeout, a connection error): the pauses before each retry; for a 429 the
 * pauses are `rateLimitPausesMs` (a per-minute quota needs the last one to reach the next minute),
 * and a Retry-After header, up to `retryAfterCapMs`, sets the pause when it is longer.
 */
export const IDENTITY_RETRY = Object.freeze({ pausesMs: [2_000, 8_000], rateLimitPausesMs: [5_000, 60_000], retryAfterCapMs: 120_000 });
/** Why identity prompts were not asked: two prompts in a row used up their 429 retries. */
const RATE_LIMITED = 'not asked: rate-limited (two prompts in a row got 429 after their retries)';
/**
 * The run's view of the node, shared by its offerings. Per model (`binding.model_id`): `downModels`
 * after a timeout or connection error until that model answers, `answeredModels` once one has. `down`:
 * the whole host, when a model that answered earlier in the run fails that way, or a second model does
 * (one dead backend on a multi-model host must not hide the others). `limited`/`rateLimited` for the
 * 429 stop (a quota is per key: node-wide). `clock` counts the run's answered requests per model (a
 * 200 with a reply text), so a failure is selective only if the same model answered after it.
 */
const runEndpoint = () => ({
  down: false, downModels: new Set(), answeredModels: new Set(), limited: 0, rateLimited: false,
  clock: { seq: 0, lastAnswer: new Map() },
});
/** Whether a model is not to be waited on: the host or that model was found unreachable. */
const unreachableModel = (endpoint, model) => endpoint.down || endpoint.downModels.has(model);
/** `safeFetch` that advances `clock` for the request's model on every answered chat request (a 200 whose JSON carries a reply text). */
function answerClock(safeFetch, clock) {
  return async (url, opts, timeoutMs) => {
    const res = await safeFetch(url, opts, timeoutMs);
    const text = await res.text();
    let body = null;
    try { body = JSON.parse(text); } catch { /* not JSON */ }
    if (res.status === 200 && typeof body?.choices?.[0]?.message?.content === 'string') {
      let model = null;
      try { model = JSON.parse(opts?.body ?? 'null')?.model ?? null; } catch { /* no model */ }
      clock.lastAnswer.set(model, ++clock.seq);
    }
    return new Response([204, 205, 304].includes(res.status) ? null : text, { status: res.status, headers: res.headers });
  };
}

/** Statuses that are endpoint failures, not refusals (with every 5xx). 401/403: a lapsed or revoked probe key looks the same as a refusal. */
const ENDPOINT_FAILURE_STATUSES = new Set([401, 403, 408, 429]);
/** A Retry-After header in ms (seconds or an HTTP date), or null. */
export function retryAfterMs(value, now = Date.now()) {
  if (value == null || value === '') return null;
  if (/^\d+$/.test(String(value).trim())) return Number(value) * 1000;
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.max(0, at - now) : null;
}
/**
 * Probe record of a Stage B run that ended "endpoint failed" while the node answered other requests
 * in it (selective). One is excused since the node's last judged run; with one already recorded, the
 * next one's failed prompts count as unanswered, and the node is disputed (ONP-3 §4a.4).
 */
export const STAGE_B_FAILED = 'identity-failed';
/** Probe record of a run that ended "endpoint failed" with nothing answered in it: the node was down. Never counts. */
export const STAGE_B_UNREACHABLE = 'identity-unreachable';
/** Selective endpoint-failed runs excused since the node's last judged Stage B. */
export const MAX_FAILED_RUNS = 1;
/** The transition reason of a dispute for identity prompts that failed again while other requests were answered. */
export const IDENTITY_FAILED_AGAIN = 'Stage B identity prompts failed in a second run while the node answered other requests';

/** 409s to identity prompts excused (the run stops unjudged and is retried) since the node's last judged Stage B. */
export const MAX_EXCUSED_409 = 3;
/** The probe record of an excused one. */
export const STAGE_B_409 = 'identity-409';

/**
 * What a 409 to an identity prompt means (ONP-3 §4a.4), by Stage C's rule: the card is re-fetched,
 * and only a really new revision excuses it. `revisionMoved()` re-fetches and returns the new
 * revision, or null when the pinned one is still current.
 * - `stale`: a new revision, within the bound: recorded, the run stops unjudged, the caller retries;
 * - `refused`: the current revision was pinned: a reply that does not match;
 * - `repin`, beyond the bound, when the re-fetched card claims the same model for the offering: the run
 *   goes on with the re-fetched card pinned (`pin.card`) and asks again; a refusal with that revision
 *   pinned then counts as a reply that does not match. Before, the run ended as not passed, never as a
 *   dispute, so a node that swapped its model could publish a new revision at every run, reach the
 *   bound each time and stay at `community` instead of `disputed` (review M4, 24 Nov). An honest node
 *   that re-prices often loses nothing: it answers with the current revision pinned.
 * - `moved`, beyond the bound, when the offering's claimed model or binding changed or is gone: the
 *   run ends as not passed (no reply was compared for the new claim; that change brings its own run).
 */
function makeOn409(store, nodeId, pin, { revisionMoved, maxExcused409 }) {
  // `status`: the reply that sent the registry to the card. Since rev. 14 scheduled runs go out on
  // the card already held, so a 404 for a model the node has just dropped gets the same rule as a
  // 409: re-fetched after the reply, excused only if the revision really moved, within the bound.
  return async (offering, status = 409) => {
    const fresh = revisionMoved ? await revisionMoved() : null;
    if (!fresh) return { kind: 'refused' };
    const since = (await store.getSchedule(nodeId, 'B'))?.last_at ?? '';
    const excused = await store.countProbes(nodeId, STAGE_B_409, since);
    if (excused >= maxExcused409) {
      const bound = `after ${excused} excused card changes since the last judged run (at most ${maxExcused409} are excused)`;
      const latest = await store.latestCard(nodeId);
      const now = latest?.revision === fresh ? latest.offerings?.find((o) => o.offering_id === offering.offering_id) : null;
      if (now && testable(now) && sameModelClaim(offering, now)) {
        pin.card = latest;
        return { kind: 'repin', offering: now, beyond: `re-pinned to revision ${fresh} ${bound}` };
      }
      return { kind: 'moved', reason: `the card revision moved again during Stage B ${bound}, and the offering's claimed model or binding changed or is gone` };
    }
    await store.recordProbe(nodeId, offering.offering_id, 'B', STAGE_B_409, false,
      `${status} with revision ${pin.card.revision} pinned; card re-indexed at ${fresh}; Stage B runs again later`);
    return { kind: 'stale' };
  };
}

/** Whether two versions of an offering claim the same model behind the same binding. */
const sameModelClaim = (a, b) => a.model?.artifact === b.model?.artifact
  && a.binding?.profile === b.binding?.profile && a.binding?.model_id === b.binding?.model_id;

/**
 * DS-ADM-02: identity check against stored references. A reply that does not match is asked once
 * more before it counts (ONP-3 §6.3 disputes only a confirmed failure: batching on an engine with
 * parallel slots can change a temperature-0 reply now and then). A 409 counts as a reply that does
 * not match unless `on409` excuses it (makeOn409).
 */
async function probeIdentity(safeFetch, pin, offering, refs, on409, retry = IDENTITY_RETRY, endpoint = runEndpoint()) {
  let matches = 0, retried = 0, refused = 0, refusedRepinned = 0, repinned = null, stop = null;
  let answered = 0, failure = null, lastFailureSeq = null, notAsked = 0;
  let current = offering;
  // One request. An endpoint failure (a 5xx, a 401, 403, 408 or 429, a 200 without a reply text, a
  // timeout, a connection error) is {failure}; any other status is {status}, for the refusal rule below.
  const once = async (prompt) => {
    try {
      const { status, text, retryAfter } = await chatOnce(safeFetch, pin.card, current, prompt);
      if (status === 200 && typeof text === 'string') return { text };
      if (status === 200 || status >= 500 || ENDPOINT_FAILURE_STATUSES.has(status)) {
        return { failure: status === 200 ? '200 without a reply text' : `status ${status}`, status429: status === 429, retryAfter: retryAfterMs(retryAfter) };
      }
      return { status };
    } catch (err) {
      return { failure: /abort|timeout/i.test(String(err?.name) + String(err?.message)) ? 'timeout' : 'connection error', thrown: true };
    }
  };
  const pause = (ms) => (ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : null);
  const model = () => current.binding?.model_id ?? null;
  // {hash} | {refused: true} | {failed: true} | {} (the run stops: `stop`).
  const ask = async (prompt, again = true) => {
    if (endpoint.rateLimited) { notAsked++; failure = RATE_LIMITED; return { failed: true }; }
    let r = await once(prompt);
    // An endpoint failure is asked again, once per pause; once the run has found this model (or the
    // host) unreachable, not again until it answers.
    for (let i = 0; r.failure && !unreachableModel(endpoint, model()) && i < retry.pausesMs.length; i++) {
      const base = (r.status429 ? retry.rateLimitPausesMs : retry.pausesMs)[i] ?? 0;
      await pause(Math.max(base, Math.min(r.retryAfter ?? 0, retry.retryAfterCapMs)));
      r = await once(prompt);
    }
    if (r.failure) {
      failure = r.failure;
      lastFailureSeq = endpoint.clock.seq;   // only this model's answer after this makes the failure selective
      if (r.thrown) {
        // The host is down when a model that answered in this run fails this way. A second model
        // failing makes it only suspect: before the next offering, one ordinary request to a model not
        // yet asked confirms it (runStageB), so two decoy models listed first cannot hide the others.
        if (endpoint.answeredModels.has(model())) endpoint.down = true;
        else if ([...endpoint.downModels].some((m) => m !== model())) endpoint.suspect = true;
        endpoint.downModels.add(model());
      }
      // Two prompts in a row that used up their 429 retries: the quota is not coming back in this run.
      endpoint.limited = r.status429 ? endpoint.limited + 1 : 0;
      if (endpoint.limited >= 2) endpoint.rateLimited = true;
      return { failed: true };
    }
    endpoint.down = false;
    endpoint.downModels.delete(model());
    endpoint.answeredModels.add(model());
    endpoint.limited = 0;
    if (r.status) {
      // A 409, or another refusal (a 404 for a model dropped since the card was fetched): only a
      // revision that really moved excuses it; with the current revision pinned it does not match.
      const what = await on409(current, r.status);
      if (what.kind === 'repin') {
        // Beyond the bound: ask again with the revision just fetched pinned; a refusal then counts.
        current = what.offering;
        repinned = what.beyond;
        if (again) return ask(prompt, false);
        refusedRepinned++;
        return { refused: true };
      }
      if (what.kind !== 'refused') { stop = what; return {}; }
      if (r.status === 409) refused++;
      return { refused: true };
    }
    answered++;
    return { hash: sha256(r.text) };
  };
  // Per prompt that did not match: `unanswered` when an ask was refused (such a mismatch is never
  // "inconclusive": judgeMismatch disputes at once, so M4's rule keeps its force); else `failed` when
  // an ask got no reply even after the retries (not judged: endpointFailedOf); else `mismatched`, a
  // reply on both asks that is not the reference's.
  let unanswered = 0, failed = 0, mismatched = 0;
  for (const ref of refs) {
    let r = await ask(ref.prompt);
    let refusedAny = Boolean(r.refused);
    // A reply that does not match (or a refusal) is asked once more; a failed ask has had its retries.
    if (!r.failed && r.hash !== ref.expected_hash && !stop) {
      retried++;
      r = await ask(ref.prompt);
      refusedAny ||= Boolean(r.refused);
    }
    if (stop) break;
    if (r.hash === ref.expected_hash) matches++;
    else if (refusedAny) unanswered++;
    else if (r.failed) failed++;
    else mismatched++;
  }
  const extra = { ...(retried ? { retried } : {}), ...(refused ? { refused } : {}), ...(unanswered ? { unanswered } : {}),
    ...(failed ? { failed, failure, last_failure_seq: lastFailureSeq } : {}), ...(failed && notAsked === failed ? { not_asked: true } : {}),
    ...(mismatched ? { mismatched } : {}), answered,
    model: model(),
    // Nothing answered and the model (or host) unreachable: the run sends this offering nothing more.
    ...(failed && !answered && unreachableModel(endpoint, model()) ? { unreachable: true } : {}),
    ...(repinned ? { repinned, refused_repinned: refusedRepinned } : {}) };
  if (stop?.kind === 'stale') return { ok: false, matches, total: refs.length, ...extra, stale: true };
  if (stop?.kind === 'moved') return { ok: false, matches, total: refs.length, ...extra, moved: true, reason: stop.reason };
  // Deterministic battery: require all prompts to match the reference distribution.
  return { ok: matches === refs.length, matches, total: refs.length, ...extra };
}

/** The needle counts as retrieved if its number appears in the reply as a whole number. */
export function needleFound(text, digits) {
  if (typeof text !== 'string') return false;
  const number = String(digits).split(':').pop();
  return new RegExp(`(^|[^0-9])${number}([^0-9]|$)`).test(text);
}

/** Characters per token for this model's tokenizer, measured from a short prompt's reported usage. */
async function calibrate(safeFetch, card, offering, corpus) {
  const tail = `\n\n${corpus.chatPrompt()}`;
  const prompt = corpus.haystack(4000 - tail.length) + tail;
  try {
    const { status, usage } = await chatOnce(safeFetch, card, offering, prompt, 4);
    const reported = usage?.prompt_tokens;
    if (status === 200 && reported > 0) return { charsPerToken: prompt.length / reported, measured: true };
  } catch { /* fall through to the default */ }
  return { charsPerToken: 4, measured: false };
}

/**
 * DS-ADM-03: retrieval at 25/50/90% of the claimed window; returns the verified cap.
 * - Prompts are sized in the model's own tokens (calibrated from reported usage), not a chars/4 guess.
 * - The fact sits near the start: engines that silently drop the front of an over-long prompt lose it,
 *   and a reported prompt_tokens well short of the target is failed as a cut prompt.
 * - The haystack, the fact and its question come from the corpus, and the number is random per probe.
 * - The cap is the largest size with every smaller size passing, so one lucky answer can't vouch for a window.
 */
async function probeContext(safeFetch, card, offering, corpus) {
  const claimed = offering.serving?.context_window ?? 4096;
  const { charsPerToken, measured } = await calibrate(safeFetch, card, offering, corpus);
  const results = [];
  let cap = 0, unbroken = true;
  for (const fraction of CONTEXT_FRACTIONS) {
    const tokens = Math.floor(claimed * fraction);
    const digits = String(10_000_000 + Math.floor(Math.random() * 89_999_999));
    const needle = corpus.needle();
    const fact = ` ${needle.fact.replace('{n}', digits)} `;
    const question = `\n\n${needle.question}`;
    const body = Math.floor(tokens * charsPerToken) - fact.length - question.length - 40; // 40: chat template slack
    const before = Math.floor(body * 0.1);
    const prompt = corpus.haystack(before) + fact + corpus.haystack(body - before) + question;
    let found = false, why = null, promptTokens = null, answered = false;
    try {
      // Prefill on modest hardware is slow: allow ~30 ms per claimed token on top of the base timeout.
      const { status, text, usage } = await chatOnce(safeFetch, card, offering, prompt, 64, 60_000 + tokens * 30);
      answered = status === 200 && typeof text === 'string';   // a reply, for the endpoint-failure bound
      promptTokens = usage?.prompt_tokens ?? null;
      if (status !== 200) why = `status ${status}`;
      else if (measured && promptTokens != null && promptTokens < tokens * 0.85) why = `prompt cut to ${promptTokens} tokens`;
      else if (!needleFound(text, digits)) why = 'number not in reply';
      else found = true;
    } catch (err) { why = /abort|timeout/i.test(String(err?.message)) ? 'timeout' : String(err?.message ?? err).slice(0, 80); }
    results.push({ fraction, tokens, found, ...(answered ? { answered } : {}), ...(promptTokens != null ? { prompt_tokens: promptTokens } : {}), ...(why ? { why } : {}) });
    if (found && unbroken) cap = tokens; else unbroken = false;
  }
  const allPassed = results.every((r) => r.found);
  return { ok: allPassed, claimed, verified_cap: allPassed ? claimed : cap, chars_per_token: Math.round(charsPerToken * 100) / 100, results };
}

/** DS-ADM-04: stepped-concurrency ramp; measures TTFT p50/p95 and rough TPS. */
async function probeCapacity(safeFetch, card, offering, corpus, { steps = CAPACITY_RAMP.steps, durationMs = CAPACITY_RAMP.durationMs } = {}) {
  const latencies = [];
  let completed = 0, failed = 0, outputTokens = 0, answered = 0;
  const deadline = Date.now() + durationMs;
  for (const concurrency of steps) {
    while (Date.now() < deadline) {
      const batch = await Promise.all(Array.from({ length: concurrency }, async () => {
        try {
          const r = await chatOnce(safeFetch, card, offering, corpus.chatPrompt(), 48);
          return r.status === 200 ? r : null;
        } catch { return null; }
      }));
      for (const r of batch) {
        if (!r) { failed++; continue; }
        completed++;
        if (typeof r.text === 'string') answered++;   // a reply with text, for the endpoint-failure bound
        latencies.push(r.latencyMs);
        outputTokens += r.usage?.completion_tokens ?? 0;
      }
      break; // one batch per step within the time budget
    }
  }
  latencies.sort((a, b) => a - b);
  const pct = (p) => latencies.length ? Math.round(latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * p))]) : null;
  const totalSeconds = Math.max(0.001, durationMs / 1000);
  return {
    ok: completed > 0 && failed / Math.max(1, completed + failed) < 0.1,
    completed, failed, answered,
    ttft_ms: { p50: pct(0.5), p95: pct(0.95) },
    tps: Math.round(outputTokens / totalSeconds),
  };
}

/**
 * The identity part of Stage B for one offering. Returns a verdict:
 * - `{ok: true}` every sampled reference matched;
 * - `{ok: false}` a reference did not match: evidence of a different model (the node is disputed);
 * - `{ok: false, unverified: true, reason}` nothing could be compared, so identity is unknown and the
 *   offering cannot be verified: no usable reference for the artefact, or a proprietary artefact
 *   claimed outside the vendor's namespace.
 */
async function identityOf(store, nodeId, safeFetch, pin, offering, { corpus, vendors, identitySample, on409, identityRetry, endpoint }) {
  const artifact = offering.model?.artifact;
  const claim = vendorClaim(artifact, nodeId, vendors);
  if (!claim.ok) return { ok: false, unverified: true, reason: `${artifact} is not this node's to claim (vendor namespace)` };
  // References captured with public prompts prove nothing: a node could have recognised them.
  const refs = (await store.getFingerprints(artifact)).filter((r) => corpus.usableReference(r.prompt));
  if (!refs.length) return { ok: false, unverified: true, reason: NO_REFERENCE };
  const asked = sample(refs, identitySample);
  const model = offering.binding?.model_id ?? null;
  if (unreachableModel(endpoint, model) || endpoint.rateLimited) {
    // An earlier offering found this model or the host unreachable (nothing has answered since), or the key rate-limited: not asked.
    const down = unreachableModel(endpoint, model);
    return { ok: false, matches: 0, total: asked.length, failed: asked.length, answered: 0, not_asked: true, model,
      ...(down ? { unreachable: true } : {}),
      failure: down ? `not asked: ${endpoint.down ? 'the node' : 'this model'} was unreachable for an earlier offering in this run` : RATE_LIMITED };
  }
  return probeIdentity(safeFetch, pin, offering, asked, on409, identityRetry, endpoint);
}


/**
 * An identity check whose only non-matching prompts got no reply even after the retries (no refusal,
 * no confirmed mismatch) is not judged: the run ends "not passed: endpoint failed", is recorded, and
 * Stage B runs again soon. The bound: when the node answered other requests in the run (selective),
 * one such run is excused since its last judged run; the next one's failed prompts count as
 * unanswered, and the node is disputed. A node that answered nothing was down, and that never counts.
 * Sets `endpointFailed` (with `reason`) or `failedAgain` on the identity verdict. `before`: selective
 * endpoint-failed runs recorded since the last judged run, counted once at the start of this run, so
 * that two offerings failing in one run are one run.
 */
async function endpointFailedOf(store, nodeId, verdict, before, clock) {
  const id = verdict.identity;
  if (id.ok || !id.failed || id.unanswered || id.mismatched || id.unverified || id.moved) return;
  // Selective: the same model answered something in this run after the offering's last failed
  // identity ask (a later identity prompt, its check request, its context or capacity probes). Another
  // model's answers say nothing (one backend of a multi-model host can be down), nor do answers before
  // it (the model may have died since). Prompts never asked are never selective.
  const selective = !id.not_asked && id.last_failure_seq != null && (clock.lastAnswer.get(id.model) ?? 0) > id.last_failure_seq;
  const what = `${id.failed} of ${id.total} identity prompts got no reply, even after retries (last: ${id.failure})`;
  if (selective && before >= MAX_FAILED_RUNS) {
    id.failedAgain = true;
    id.unanswered = id.failed;
    await store.recordProbe(nodeId, verdict.offering_id, 'B', STAGE_B_FAILED, false,
      `${what}, while the node answered other requests, again since its last judged run (${before} such run excused): counted as unanswered`);
    return;
  }
  id.endpointFailed = true;
  id.reason = `endpoint failed: ${what}`;
  await store.recordProbe(nodeId, verdict.offering_id, 'B', selective ? STAGE_B_FAILED : STAGE_B_UNREACHABLE, false,
    selective
      ? `${what}, while the node answered other requests: not passed and not judged; Stage B runs again soon, and the next such run before a judged one counts them as unanswered`
      : `${what}, and the node answered nothing in the run: not passed and not judged; Stage B runs again soon`);
}

/**
 * Run Stage B for every offering the tests can call (TESTED_PROFILES). Records probes + observations;
 * returns per-offering verdicts, and in `untested` the offerings it could not call.
 * Not ok, with `reason`, when the card is unsigned (`signed: false`), when no offering can be
 * tested, when any tested offering's identity could not be checked (no reference: unverified, not a
 * dispute), or when the capacity ramp fails. `identityFailed` (a reference mismatch) means disputed.
 * `stale`: an excused 409 stopped the run unjudged. `revisionMoved` (see makeOn409): without it,
 * every 409 to an identity prompt counts as a reply that does not match.
 */
export async function runStageB(store, nodeId, card, {
  safeFetch, capacity = {}, corpus = DEV_CORPUS, vendors = vendorTable(), signed = true, identitySample = IDENTITY_SAMPLE,
  revisionMoved = null, maxExcused409 = MAX_EXCUSED_409, identityRetry = IDENTITY_RETRY, random = Math.random,
} = {}) {
  // The card the run pins: the one held, until a refusal beyond the bound re-pins the fetched one.
  const pin = { card };
  const on409 = makeOn409(store, nodeId, pin, { revisionMoved, maxExcused409 });
  const untested = untestedOfferings(card);
  if (!signed) {
    await store.recordProbe(nodeId, null, 'B', 'signature', false, UNSIGNED_CARD);
    return { ok: false, identityFailed: false, reason: UNSIGNED_CARD, verdicts: [], untested };
  }
  if (!card.offerings.some(testable)) {
    return { ok: false, identityFailed: false, reason: NO_TESTED_OFFERINGS, verdicts: [], untested };
  }
  const verdicts = [];
  // Selective endpoint-failed runs since the last judged one, counted before this run records any.
  const failedRunsBefore = await store.countProbes(nodeId, STAGE_B_FAILED, (await store.getSchedule(nodeId, 'B'))?.last_at ?? '');
  // The offering as the pinned card lists it now (a re-pin replaces the card mid-run).
  const pinned = (o) => pin.card.offerings.find((p) => p.offering_id === o.offering_id) ?? o;
  // Shared by the run's offerings (one endpoint): unreachable or rate-limited, and the answer clock.
  const endpoint = runEndpoint();
  safeFetch = answerClock(safeFetch, endpoint.clock);

  // First every offering's identity prompts, then the heavier probes: the run's own load (context
  // probes, capacity ramps) must not rate-limit a later offering's identity asks. In a random order,
  // so that the operator cannot choose which models are asked first.
  const order = card.offerings.filter(testable);
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  for (const listed of order) {
    const offering = pinned(listed);
    const verdict = { offering_id: offering.offering_id, artifact: offering.model?.artifact ?? null, identity: null, context: null, capacity: null };
    const model = offering.binding?.model_id ?? null;
    if (endpoint.suspect && !endpoint.down && !endpoint.downModels.has(model) && !endpoint.answeredModels.has(model)) {
      // Two models failed with a timeout or connection error: is the host down? One ordinary request
      // (like a blind invocation) to this model, not yet asked, decides. Answered, or any reply at
      // all: the host is up, and the run goes on asking. A timeout or connection error: the host is down.
      endpoint.suspect = false;
      try { await chatOnce(safeFetch, pin.card, offering, corpus.chatPrompt()); } catch { endpoint.down = true; }
    }

    verdict.identity = await identityOf(store, nodeId, safeFetch, pin, offering, { corpus, vendors, identitySample, on409, identityRetry, endpoint });
    if (verdict.identity.stale) {
      // The card's revision really moved (an excused 409, recorded). Abort without judging: the caller retries.
      return { ok: false, identityFailed: false, stale: true, verdicts: [...verdicts, verdict], untested };
    }
    const { matches, total, refused, repinned, refused_repinned: refusedRepinned, failed, failure } = verdict.identity;
    await store.recordProbe(nodeId, offering.offering_id, 'B', 'identity', verdict.identity.ok,
      verdict.identity.unverified ? `identity unverified: ${verdict.identity.reason}`
        : verdict.identity.moved ? `not judged: ${verdict.identity.reason}`
          : `${matches}/${total} reference matches${refused ? `; ${refused} replies refused with 409, the current card revision pinned` : ''}`
            + (failed ? `; ${failed} prompts got no reply, even after retries (last: ${failure})` : '')
            + (repinned ? `; ${repinned}${refusedRepinned ? `, then ${refusedRepinned} refusals with it pinned, counted as replies that do not match` : ''}` : ''));
    if (verdict.identity.moved) {
      // Beyond the bound, and the claimed model changed: not passed, and nothing more is sent.
      return { ok: false, identityFailed: false, reason: `${offering.offering_id}: ${verdict.identity.reason}`, verdicts: [...verdicts, verdict], untested };
    }
    verdicts.push(verdict);
  }
  // Verdicts (and the heavier probes) in card order.
  const cardIndex = new Map(card.offerings.map((o, i) => [o.offering_id, i]));
  verdicts.sort((a, b) => cardIndex.get(a.offering_id) - cardIndex.get(b.offering_id));

  // Each model found unreachable (a timeout or connection error, nothing answered since) gets one
  // ordinary request before the run stops sending to it, like a blind invocation (a chat prompt,
  // temperature 0, 64 tokens, the usual timeout): a model that hangs only on identity prompts answers
  // it, and its failures are then selective (the bound applies) and its probes run; a dead backend fails it.
  for (const model of [...endpoint.downModels]) {
    const verdict = verdicts.find((v) => v.identity?.model === model && !v.identity.not_asked) ?? verdicts.find((v) => v.identity?.model === model);
    if (!verdict) continue;
    try {
      const check = await chatOnce(safeFetch, pin.card, pinned({ offering_id: verdict.offering_id }), corpus.chatPrompt());
      if (check.status === 200 && typeof check.text === 'string') {
        endpoint.downModels.delete(model);
        endpoint.answeredModels.add(model);
        endpoint.down = false;
      }
    } catch { /* still down */ }
  }

  for (const verdict of verdicts) {
    let offering = pinned({ offering_id: verdict.offering_id });
    if (unreachableModel(endpoint, offering.binding?.model_id ?? null)) {
      // The host or this model was unreachable when last asked: nothing more is sent to it (a context
      // probe can wait up to an hour on a large window).
      verdict.skipped = endpoint.down ? 'endpoint unreachable' : 'model unreachable';
      await endpointFailedOf(store, nodeId, verdict, failedRunsBefore, endpoint.clock);
      continue;
    }

    verdict.context = await probeContext(safeFetch, pin.card, offering, corpus);
    await store.recordProbe(nodeId, offering.offering_id, 'B', 'context', verdict.context.ok,
      `claimed ${verdict.context.claimed}, verified ${verdict.context.verified_cap}`,
      verdict.context);
    // Every run replaces the last result: a pass stores the full claimed window, which lifts an
    // earlier cap; 0 = nothing verified, shown as unverified rather than trusting the claim.
    await store.setObservation(nodeId, offering.offering_id, 'context_cap', verdict.context.verified_cap);

    verdict.capacity = await probeCapacity(safeFetch, pin.card, offering, corpus, capacity);
    if (!verdict.capacity.ok) {
      // A failed ramp on a card that has since moved (the model dropped or changed during the run)
      // is not judged, by the same rule and bound as a 409.
      const what = await on409(offering, 'capacity failure');
      if (what.kind === 'stale') return { ok: false, identityFailed: false, stale: true, verdicts, untested };
      if (what.kind === 'moved') return { ok: false, identityFailed: false, reason: `${offering.offering_id}: ${what.reason}`, verdicts, untested };
      // Beyond the bound, same model: the ramp once more with the fetched card pinned, and that one counts.
      if (what.kind === 'repin') { offering = what.offering; verdict.capacity = await probeCapacity(safeFetch, pin.card, offering, corpus, capacity); }
    }
    await store.recordProbe(nodeId, offering.offering_id, 'B', 'capacity', verdict.capacity.ok, null, verdict.capacity);
    if (verdict.capacity.ttft_ms.p50 != null) {
      await store.setObservation(nodeId, offering.offering_id, 'ttft_ms', verdict.capacity.ttft_ms);
      await store.setObservation(nodeId, offering.offering_id, 'tps', verdict.capacity.tps);
    }
    // Only now: whether the node answered the run's other requests decides the endpoint-failure bound.
    await endpointFailedOf(store, nodeId, verdict, failedRunsBefore, endpoint.clock);
  }

  const identityFailed = verdicts.some(identityMismatch);
  const unverified = verdicts.filter((v) => v.identity.unverified);
  const endpointFailed = verdicts.filter((v) => v.identity.endpointFailed);
  const capacityFailed = verdicts.filter((v) => !v.skipped && !v.capacity?.ok);
  const reasons = [
    ...unverified.map((v) => `${v.offering_id}: identity unverified (${v.identity.reason})`),
    ...endpointFailed.map((v) => `${v.offering_id}: identity not judged (${v.identity.reason})`),
    ...capacityFailed.map((v) => `${v.offering_id}: capacity ramp failed`),
  ];
  const ok = !identityFailed && reasons.length === 0;
  // `endpointFailed`: not judged (the scheduler retries soon and keeps the last judged run's time).
  return { ok, identityFailed, ...(!identityFailed && endpointFailed.length ? { endpointFailed: true } : {}),
    ...(ok || identityFailed ? {} : { reason: reasons.join('; ') }), verdicts, untested };
}
