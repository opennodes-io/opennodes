# OpenNodes Node Kit (Python) — MVP

Implements REQ-003 (subset): a reverse proxy that turns any **OpenAI-compatible engine**
(vLLM, TGI, Ollama — all expose `/v1`) into a conforming ONP Node without touching the engine.

Requires Python ≥3.11. Dependencies: `aiohttp`, `cryptography`.

## What it does

- **`onp-node init`** — interrogates the engine's `/v1/models`, writes `onp-node.toml`
  (operator fills in pricing / data policy / identity) and generates an Ed25519 signing key.
- **`onp-node serve`** — serves the signed Node Card at `/.well-known/open-node.json`, JWKS,
  the HTTP challenge endpoint, `/onp/health`, and proxies `/v1/models` + `/v1/chat/completions`
  with the ONP layer: header validation (409 `offering-mismatch` / `price_changed`), usage
  accounting (engine `usage` passed through; approximated when the engine omits it), and
  **signed receipts** — inline JWS header for non-streaming, by-URL (`/onp/receipts/{id}`,
  materialized after the stream ends) for streaming. Every receipt is appended to
  `onp-receipts.jsonl` — your audit trail: ids, token counts, amount and request hash, never
  prompt text — and the newest 50,000 stay retrievable by id, also after a restart
  (`[receipts] file` / `keep` in `onp-node.toml`; `file = ""` keeps them in memory only; the
  file grows ~0.8 KB per request, rotate it like any log). Plain OpenAI traffic without ONP headers
  passes untouched (NK-INV-02) — existing engine users are unaffected — with the limits below.
  - **Errors name whose fault it is.** A request the engine refuses (400, 413, 422, 429) comes back
    with that status and the engine's message; any other engine error is a 502.
  - **Over-long prompts are refused, not cut.** Ollama's `/v1` drops part of a prompt that exceeds the
    context window and answers as if nothing happened. In front of Ollama the kit has it count a
    prompt that might not fit, and answers 400 `context-length-exceeded` with the size and the limit.
    A reply is capped at the room the prompt leaves, so that Ollama doesn't drop the start of the
    conversation halfway through; it then ends with `finish_reason: "length"`. The kit also passes on
    `max_completion_tokens`, which Ollama ignores, as `max_tokens`.
  - **A bounded queue**, if you set `[serving] max_concurrency`: that many requests run at once,
    `max_waiting` more wait (default 8), and the rest get a 429 with `Retry-After`. Set it to what the
    engine runs in parallel (`OLLAMA_NUM_PARALLEL`). Keep `max_waiting` at 8 or more: registries test
    a node with 8 requests at once, beside whatever else it is serving.
  - **`/v1/models` says what marketplaces ask for**: price, context window, longest reply, features,
    quantization and, with `[node] locations`, where it is served (OpenRouter's model document, 2.4).
- **`onp-node check`** — client-side Stage A self-test (card, signature, health,
  models agreement, blind invocation with usage + receipt); `register` refuses to submit
  while it fails (NK-REG-04, `--force` overrides).
- **`onp-node register <registry>`** — submits the card URL, stages the HTTP challenge token
  (the kit serves it itself), completes verification, prints the resulting tier + Stage A verdict.

## Cross-language proof

`tests/test_e2e.py` runs a mock engine → the kit → **the real JS registry as a subprocess**:
registration, challenge, card **signature verification across languages** (Python Ed25519
signer, JS verifier, byte-identical stable JSON), Stage A pass to `community`, search with
real pricing, pinned invoke with Python-verified receipt math, streaming receipt-by-URL,
both 409s, and untouched plain-OpenAI traffic.

```
python -m venv .venv
.venv\Scripts\python -m pip install aiohttp cryptography
.venv\Scripts\python -m unittest discover -s tests
```

## Real deployment (e.g. Ollama on this machine)

```
pipx install onp-node==0.1.12    # from PyPI; from a checkout: pipx install ./node-kit
onp-node init --engine http://127.0.0.1:11434/v1 --id org.example.ai --public-url https://ai.example.org
# The node id must be the reverse of the host that serves it (ai.example.org -> org.example.ai, or a
# name below it such as org.example.ai.box): registries accept a card only from a host that controls the id.
# review onp-node.toml (pricing, data_policy), then:
onp-node serve                   # add --mdns (pip install 'onp-node[mdns]') so LAN clients such as onp-ollama discover it;
                                 # onp-ollama uses a discovered node only when you pin its card key (onp-ollama --show-pin, then --pin)
onp-node check
onp-node register https://registry.example.org
```

**Describe each model** so clients route well — a 235B model on four H100s and a 3B model on a
laptop must not look alike. Ollama engines report size, quantization and tool/vision support
themselves; vLLM reports the context length it serves (`max_model_len`). Add or correct the rest
in `onp-node.toml`, keyed by the engine's model id:

```toml
[model."Qwen/Qwen3-235B-A22B-FP8"]
params_b = 235
supports = ["tool_calls", "json_mode"]   # also "vision"
languages = ["en", "de", { lang = "pl", grade = "native" }]
expected_tps = 60                        # claimed; the registry's measurements are shown beside it
```

**Name the weights.** Each offering's `model.artifact` is the public record registries check the
model's identity against before they grant the verified tier. The kit writes `ollama:<name>` for an
Ollama model (`ollama:llama3.2:1b`; the tag names the quantization), `hf:<org>/<repo>` for a
Hugging Face id or an Ollama pull from `hf.co/…`. For a model you created under a local name, name
the weights yourself:

```toml
[model."bielik-1.5b-v3.0-instruct:latest"]
artifact = "ollama:SpeakLeash/bielik-1.5b-v3.0-instruct:Q8_0"
```

A bare model id on another engine has no public record the kit can name, so it falls back to
`urn:proprietary:<your namespace>:<model>`: registries accept that only from your own namespace and
can never verify it, and `serve` warns about it. Stage B runs on the registry's schedule, not on
request, and needs a signed card (the kit signs it) and identity references the registry captures.

## Card-only listing (you already run an OpenAI-compatible API)

If you operate a production API and won't put a proxy in its path, list it with a static card instead. The kit signs the card once; you host two JSON files on your domain; the registry probes your real API with a key you provide.

```
pipx install onp-node==0.1.12
onp-node init --engine https://api.example.com/v1 --id com.example.ai --public-url https://ai.example.com   # ONP_ENGINE_KEY=<key> if /models needs one
# edit onp-node.toml: pricing (per MTok), schemes = ["prepaid"], data_policy, optional [hardware]
onp-node card --signup https://console.example.com/keys --out well-known
# host well-known/open-node.json and well-known/jwks.json at https://ai.example.com/.well-known/
ONP_PROBE_KEY=<a key with a small quota> onp-node register https://registry.opennodes.io \
    --card-url https://ai.example.com/.well-known/open-node.json --probe-key-env ONP_PROBE_KEY
# it prints a challenge: publish it as /.well-known/onp-challenge/<token> or a DNS TXT record; the command waits
```

- The node id is the reverse of the host serving the card (`ai.example.com` → `com.example.ai`); your API may live on any host.
- **Behind a CDN** (Cloudflare, Fastly, …) the registry cannot locate your server from its address, and a node without a passing server-location check stays out of the trusted pool for personal data. Declare the public addresses of the servers behind the CDN in `[node] origin_addresses`: the registry then connects to each one directly, requires a publicly trusted certificate for your API's host name and the same model list (`/v1/models`) as your API gives through the CDN, and locates that address instead (ONP-2 §4, ONP-3 §6.4). The node signs its card, and origin addresses count only in a signed card: by declaring them you state that the CDN forwards your API only to these servers. An origin reachable only through a tunnel cannot be checked.
- `country` and `[data_policy]` are your declarations, and registries show them as declared. Give `[data_policy] source` (your published privacy policy or data processing terms) and `checked` (its date) so clients can read what you committed to.
- The probe key is held as pending until your challenge passes, is sent only to your card's own endpoints, and never appears in any registry API. Give it a small dedicated quota.
- Every probe that carries the probe key is easy for you to pick out, so a card-only listing stays at community, even when it passes, until the registry has bought access to your API as an ordinary customer. From then on probes use that access instead, and the next scheduled Stage B can verify the listing.
- `health` defaults to your `/models` endpoint. Card-only listings carry no ONP receipts and no revision enforcement — clients call your API exactly as they do today.
- Once you're verified, imported catalog listings that point at your own API (for example from models.dev) are retired automatically, so your verified listing replaces them rather than appearing beside them. Listings that reach your models through Hugging Face's or OpenRouter's routers stay: those are their routes, not yours.

## MVP shortcuts (vs REQ-003)

- Prepaid API-key management (`onp-node keys`), per-client rate limits, probe-allowance
  accounting, Prometheus metrics, status UI: not yet built (NK-PAY-02/03, NK-INV-04, NK-REG-05).
- Engine adapters beyond the OpenAI-compatible surface (Ollama `/api/tags` fallback,
  TGI `/info` details, capability probing for tool_calls/vision) are minimal: models come
  from `/v1/models` only, `supports` defaults to `["streaming"]`.
- Card revision changes require a serve restart; no `apply`/ping-on-revision yet (NK-REG-02).
- TLS termination is assumed to happen in front (reverse proxy/ingress).
