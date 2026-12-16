"""The Node Kit server (NK-INV/NK-PAY/NK-REG): a reverse proxy in front of an
OpenAI-compatible engine. The engine is untouched; the kit adds the ONP layer:
card + JWKS + challenge serving, ONP header validation (409s), usage accounting,
signed receipts (inline for non-streaming, by-URL for streams), and health."""
import asyncio
import hashlib
import json
import re
import uuid
from collections import OrderedDict, deque
from datetime import datetime, UTC
from decimal import Decimal
from pathlib import Path

from aiohttp import web, ClientSession, ClientTimeout

from .jws import sign_json, sign_card, public_jwk


def _now() -> str:
    return datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


def _approx_tokens(text: str) -> int:
    return max(1, len(text) // 4)


# Engine refusals that are about the client's request: passed on with their own status, so a client's
# mistake is not recorded as this node's downtime. Any other engine error (a 5xx, a 401, a 404 for a
# model the card offers) is the node's to fix and stays a 502.
CLIENT_ERRORS = {400: "invalid-request", 413: "request-too-large", 422: "invalid-request", 429: "rate-limited"}
BUSY_RETRY_AFTER_S = 5


def _engine_message(text: str) -> str:
    """The message inside an engine's error body (OpenAI, vLLM and Ollama shapes), or the body itself."""
    try:
        body = json.loads(text)
        error = body.get("error", body)
        return str((error.get("message") if isinstance(error, dict) else error) or text)[:500]
    except (ValueError, AttributeError):
        return text[:500]


def _too_long(tokens, window) -> str:
    return (f"This model's maximum context length is {window} tokens. However, your messages resulted in "
            f"{tokens} tokens. Please shorten them.")


def _ollama_messages(messages: list) -> list:
    """OpenAI chat messages as Ollama's /api/chat takes them. Like Ollama's own /v1 layer, each content
    part becomes a message of its own, so that the rendered prompt, and with it the token count and
    the prompt cache, is the one the real request gets."""
    out = []
    for m in messages:
        content = m.get("content")
        for part in content if isinstance(content, list) else [{"type": "text", "text": content or ""}]:
            if part["type"] == "text":
                out.append({"role": m["role"], "content": part["text"]})
            elif part["type"] == "image_url":
                url = part["image_url"]["url"] if isinstance(part["image_url"], dict) else part["image_url"]
                out.append({"role": m["role"], "content": "", "images": [url.split(",", 1)[1]]})
        if m.get("tool_calls"):
            out[-1]["tool_calls"] = [{"function": {"name": c["function"]["name"],
                                                   "arguments": json.loads(c["function"]["arguments"] or "{}")}}
                                     for c in m["tool_calls"]]
    return out


def _usd_per_token(per_mtok) -> str:
    """A per-million price as the plain decimal string per token that model lists use."""
    text = format(Decimal(str(per_mtok)) / 1_000_000, "f")
    return text.rstrip("0").rstrip(".") or "0" if "." in text else text


QUANTIZATIONS = {"int4", "int8", "fp4", "mxfp4", "nvfp4", "fp6", "fp8", "mxfp8", "fp16", "bf16", "fp32"}


def _quantization(name) -> str | None:
    """An engine's quantization name in the vocabulary of model lists (Ollama's Q4_K_M is int4, F16 is fp16)."""
    name = str(name or "").lower()
    gguf = re.match(r"i?q([48])(_|$)", name)
    name = f"int{gguf[1]}" if gguf else {"f16": "fp16", "f32": "fp32"}.get(name, name)
    return name if name in QUANTIZATIONS else None


def model_entry(offering: dict, node: dict) -> dict:
    """One /v1/models entry: the OpenAI fields plus what the card says about the offering, as a
    provider model document (schema 2.4) that marketplaces such as OpenRouter read."""
    serving, pricing = offering["serving"], offering["pricing"]
    supports = serving.get("supports", [])

    def price(kind, field):   # the format takes prices in USD only
        if pricing.get("currency", "USD") != "USD":
            return {}
        return {"pricing": [{"type": kind, "unit": "token", "cost_usd": _usd_per_token(pricing.get(field, 0))}]}

    features = {"tools": "tool_calls", "response_format": "json_mode", "structured_outputs": "structured_outputs"}
    sites = [l for l in offering.get("locations", node.get("locations", [])) if l.get("status", "live") == "live"]
    quantization = _quantization(offering["model"].get("quantization"))
    artifact = offering["model"].get("artifact", "")
    return {
        "id": offering["binding"]["model_id"], "object": "model", "owned_by": node["id"],
        "schema_version": "2.4",
        "name": offering["model"]["name"],
        **({"hugging_face_id": artifact[3:]} if artifact.startswith("hf:") else {}),
        **({"quantization": quantization} if quantization else {}),
        "input_modalities": [
            {"type": "text",
             "supported_inputs": {"max_context_length": {"value": serving["context_window"], "unit": "token"}},
             **price("prompt", "input_per_mtok")},
            *([{"type": "image"}] if "vision" in supports else []),
        ],
        "output_modalities": [{
            "type": "text",
            "max_length": {"value": serving["max_output_tokens"], "unit": "token"},
            "streaming": "streaming" in supports,
            "supported_parameters": {
                "max_tokens": {"type": "integer", "min": 1, "max": serving["max_output_tokens"], "unit": "token"},
                **{name: {"type": "boolean"} for name, value in features.items() if value in supports},
            },
            **price("completion", "output_per_mtok"),
        }],
        **({"is_free": True} if pricing.get("schemes") == ["free"] else {}),
        **({"datacenters": [{"country_code": l["region"][:2], "region": l["region"]} for l in sites]} if sites else {}),
    }


class ReceiptStore:
    """Signed receipts this node issued, retrievable by id (streams announce theirs by URL).
    Memory holds the newest `keep`; with `path`, every receipt is also appended to a JSON-lines
    file (the operator's audit trail) and the newest `keep` are reloaded on restart."""

    def __init__(self, keep: int = 50_000, path=None):
        self.keep = max(1, int(keep))
        self.path = Path(path) if path else None
        self._items: OrderedDict[str, str] = OrderedDict()
        if self.path and self.path.exists():
            with self.path.open(encoding="utf-8") as f:
                for line in deque(f, maxlen=self.keep):
                    try:
                        rec = json.loads(line)
                        self._remember(rec["receipt_id"], rec["jws"])
                    except (ValueError, KeyError, TypeError):
                        continue  # a torn last line after a crash, or foreign content

    def _remember(self, receipt_id: str, jws: str):
        self._items[receipt_id] = jws
        self._items.move_to_end(receipt_id)
        while len(self._items) > self.keep:
            self._items.popitem(last=False)

    def add(self, receipt_id: str, jws: str):
        self._remember(receipt_id, jws)
        if self.path:
            # Opened per write so external rotation (logrotate) needs no signal.
            with self.path.open("a", encoding="utf-8") as f:
                f.write(json.dumps({"receipt_id": receipt_id, "jws": jws}) + "\n")

    def get(self, receipt_id: str):
        return self._items.get(receipt_id)

    def __len__(self):
        return len(self._items)


class NodeKitServer:
    def __init__(self, card: dict, private_key, engine_base: str, challenge_file=None, engine_timeout_s: float = 300,
                 receipts_keep: int = 50_000, receipts_file=None, ollama: bool = False,
                 max_concurrency: int | None = None, max_waiting: int = 8):
        self.key = private_key
        # CPU-only engines need minutes to read a long prompt; too short a limit turns a
        # registry context probe into a 504 instead of a measurement.
        self.engine_timeout_s = float(engine_timeout_s)
        self.card = sign_card(card, private_key)
        self.engine_base = engine_base.rstrip("/")
        self.challenge_file = challenge_file
        self.receipts = ReceiptStore(receipts_keep, receipts_file)
        self.offering_by_model = {o["binding"]["model_id"]: o for o in card["offerings"]}
        self.session: ClientSession | None = None
        self.ollama = ollama
        # Requests in the engine at once, and in line behind them; None: no limit, the engine queues.
        self.slots = asyncio.Semaphore(max_concurrency) if max_concurrency else None
        self.max_waiting = max_waiting
        self.waiting = 0

    # -- helpers -------------------------------------------------------------
    def _problem(self, status, type_, detail, headers=None):
        return web.json_response(
            {"type": f"https://opennodes.io/problems/{type_}", "title": type_,
             "status": status, "detail": detail,
             # the same for OpenAI clients, which read `error`
             "error": {"message": detail, "type": type_, "code": type_}},
            status=status, content_type="application/problem+json", headers=headers)

    async def _count_prompt(self, body: dict):
        """How many tokens Ollama makes of this prompt, or its refusal of one over the limit.

        Ollama's /v1 drops the middle of an over-long prompt and answers with a 200. Its /api/chat
        refuses one when told `truncate: false`, before any work. A prompt that fits is read here and
        stays in the engine's prompt cache, so the request that follows does not read it again.
        Returns (tokens, None), (None, refusal), or (None, None) when the engine did not say."""
        try:
            messages = _ollama_messages(body["messages"])
        except (KeyError, TypeError, ValueError, AttributeError, IndexError):
            return None, None   # malformed, or a form unknown here: the engine's answer to the request stands
        origin = self.engine_base.removesuffix("/v1")
        async with self.session.post(f"{origin}/api/chat", json={
                "model": body["model"], "messages": messages, "stream": False, "truncate": False,
                **({"tools": body["tools"]} if body.get("tools") else {}),
                "options": {"num_predict": 1}}) as r:
            text = await r.text()
            if r.status == 200:
                return json.loads(text).get("prompt_eval_count"), None
            message = _engine_message(text)
            if r.status != 400 or "context" not in message.lower():
                return None, None
            counts = re.findall(r"(\d+) tokens", message)   # "request (12678 tokens) exceeds … (8192 tokens)"
            return None, _too_long(*counts) if len(counts) == 2 else message

    async def _fit_window(self, raw: bytes, body: dict, offering: dict):
        """The request as the engine should get it, so that nothing is dropped without a word:
        (bytes, None), or (None, refusal) for a prompt over the context window.

        Ollama also drops the older half of the context when a reply runs past the window, so a reply
        is capped at the room the prompt leaves and ends with finish_reason `length` instead. Other
        engines (vLLM, TGI) refuse both cases themselves."""
        window, longest = offering["serving"]["context_window"], offering["serving"]["max_output_tokens"]
        asked = body.get("max_tokens") or body.get("max_completion_tokens")
        if not isinstance(asked, (int, type(None))):
            return raw, None   # malformed (Ollama takes whole numbers only): the engine says so
        asked = asked if asked and asked > 0 else None   # Ollama reads a negative number as "no limit"
        # A prompt has no more tokens than the request has bytes: most requests need no count.
        room = window - len(raw)
        if room < (asked or longest):
            tokens, refusal = await self._count_prompt(body)
            if refusal:
                return None, refusal
            if not tokens:
                return raw, None
            room = window - tokens
            if room < 1:
                return None, _too_long(tokens, window)
        limit = min(asked or room, room)
        if body.get("max_tokens") == limit:
            return raw, None
        # No limit, one past the window, or `max_completion_tokens`, which Ollama ignores.
        return json.dumps({**body, "max_tokens": limit}).encode(), None

    def _make_receipt(self, offering, usage, request_bytes, pinned_revision, scheme="free", receipt_id=None):
        pricing = offering["pricing"]
        amount = round(
            pricing.get("input_per_mtok", 0) * usage["prompt_tokens"] / 1_000_000
            + pricing.get("output_per_mtok", 0) * usage["completion_tokens"] / 1_000_000, 6)
        payload = {
            "receipt_id": receipt_id or f"r_{uuid.uuid4()}",
            "node_id": self.card["node"]["id"],
            "offering_id": offering["offering_id"],
            "card_revision": pinned_revision or self.card["revision"],
            "request_hash": "sha256:" + hashlib.sha256(request_bytes).hexdigest(),
            "usage": usage,
            "amount": {"currency": pricing.get("currency", "USD"), "value": amount},
            "scheme": scheme,
            "issued_at": _now(),
        }
        jws = sign_json(payload, self.key)
        self.receipts.add(payload["receipt_id"], jws)
        return payload["receipt_id"], jws

    # -- routes --------------------------------------------------------------
    async def well_known_card(self, _req):
        return web.json_response(self.card, headers={"cache-control": "max-age=60"},
                                 content_type="application/open-node+json")

    async def jwks(self, _req):
        return web.json_response({"keys": [public_jwk(self.key)]})

    async def challenge(self, req):
        token = req.match_info["token"]
        active = None
        if self.challenge_file and self.challenge_file.exists():
            active = self.challenge_file.read_text().strip()
        if active and token == active:
            return web.json_response({"token": token})
        return self._problem(404, "unknown-challenge", token)

    async def health(self, _req):
        return web.json_response({"status": "ok"})

    async def get_receipt(self, req):
        jws = self.receipts.get(req.match_info["rid"])
        if not jws:
            return self._problem(404, "unknown-receipt", req.match_info["rid"])
        return web.Response(text=jws, content_type="text/plain")

    async def models(self, _req):
        data = [model_entry(o, self.card["node"]) for o in self.offering_by_model.values()]
        return web.json_response({"object": "list", "data": data})

    async def chat(self, req):
        raw = await req.read()
        try:
            body = json.loads(raw)
        except ValueError:
            return self._problem(400, "bad-json", "request body is not JSON")
        if not isinstance(body, dict):
            return self._problem(400, "bad-json", "request body is not a JSON object")

        offering = self.offering_by_model.get(str(body.get("model")))
        if not offering:
            return self._problem(404, "model-not-found", str(body.get("model")))

        # ONP headers are additive (NK-INV-02): plain OpenAI traffic passes untouched.
        onp_offering = req.headers.get("onp-offering")
        expected = f"{self.card['node']['id']}/{offering['offering_id']}"
        if onp_offering and onp_offering != expected:
            return self._problem(409, "offering-mismatch", onp_offering)
        pinned = req.headers.get("onp-card-revision")
        if pinned and pinned != self.card["revision"]:
            return self._problem(409, "price_changed",
                                 f"pinned {pinned}, current {self.card['revision']}")

        if self.slots is None:
            return await self._forward(req, raw, body, offering, pinned)
        if self.slots.locked() and self.waiting >= self.max_waiting:
            return self._problem(429, "rate-limited", "this node is at its limit of simultaneous requests; try again shortly",
                                 headers={"retry-after": str(BUSY_RETRY_AFTER_S)})
        self.waiting += 1
        try:
            await self.slots.acquire()
        finally:
            self.waiting -= 1
        try:
            return await self._forward(req, raw, body, offering, pinned)
        finally:
            self.slots.release()

    async def _forward(self, req, raw, body, offering, pinned):
        """Send a validated request to the engine and answer with its reply and a receipt."""
        to_engine = raw
        if self.ollama:
            to_engine, refusal = await self._fit_window(raw, body, offering)
            if refusal:
                return self._problem(400, "context-length-exceeded", refusal)
        upstream = await self.session.post(f"{self.engine_base}/chat/completions", data=to_engine,
                                           headers={"content-type": "application/json"})
        if upstream.status != 200:
            message = _engine_message(await upstream.text())
            if upstream.status in CLIENT_ERRORS:
                retry = upstream.headers.get("retry-after")
                return self._problem(upstream.status, CLIENT_ERRORS[upstream.status], message,
                                     headers={"retry-after": retry} if retry else None)
            return self._problem(502, "engine-error", f"engine returned {upstream.status}: {message}")

        if body.get("stream"):
            # Receipt content is unknown until the stream ends -> ONP-Receipt carries a URL.
            receipt_id = f"r_{uuid.uuid4()}"
            public = self.card["endpoints"]["health"].rsplit("/onp/", 1)[0]
            resp = web.StreamResponse(headers={
                "content-type": upstream.headers.get("content-type", "text/event-stream"),
                "onp-receipt": f"{public}/onp/receipts/{receipt_id}",
            })
            await resp.prepare(req)
            usage = None
            prompt_text = "\n".join(m.get("content", "") for m in body.get("messages", [])
                                    if isinstance(m.get("content"), str))
            completion_chars = 0
            async for chunk in upstream.content.iter_any():
                await resp.write(chunk)
                for line in chunk.decode("utf-8", "ignore").splitlines():
                    if line.startswith("data: ") and line != "data: [DONE]":
                        try:
                            evt = json.loads(line[6:])
                            usage = evt.get("usage") or usage
                            delta = evt.get("choices", [{}])[0].get("delta", {}).get("content")
                            if delta:
                                completion_chars += len(delta)
                        except (json.JSONDecodeError, IndexError):
                            pass
            await resp.write_eof()
            if usage is None:  # engine omitted stream usage: approximate (NK-INV-01)
                usage = {"prompt_tokens": _approx_tokens(prompt_text),
                         "completion_tokens": max(1, completion_chars // 4)}
                usage["total_tokens"] = usage["prompt_tokens"] + usage["completion_tokens"]
            # Issued under the id already announced in the ONP-Receipt URL.
            self._make_receipt(offering, usage, raw, pinned, receipt_id=receipt_id)
            return resp

        payload = await upstream.json()
        usage = payload.get("usage")
        if not usage or "prompt_tokens" not in usage:
            prompt_text = "\n".join(m.get("content", "") for m in body.get("messages", [])
                                    if isinstance(m.get("content"), str))
            reply = payload.get("choices", [{}])[0].get("message", {}).get("content") or ""
            usage = {"prompt_tokens": _approx_tokens(prompt_text),
                     "completion_tokens": _approx_tokens(reply)}
            usage["total_tokens"] = usage["prompt_tokens"] + usage["completion_tokens"]
            payload["usage"] = usage
        _rid, jws = self._make_receipt(offering, usage, raw, pinned)
        return web.json_response(payload, headers={"onp-receipt": jws})

    # -- lifecycle -----------------------------------------------------------
    def build_app(self) -> web.Application:
        # Nodes SHOULD serve browser clients (registry playgrounds, web agents):
        # permissive CORS with the ONP headers allowed and receipts exposed.
        @web.middleware
        async def cors(request, handler):
            if request.method == "OPTIONS":
                resp = web.Response(status=204)
            else:
                resp = await handler(request)
            resp.headers["Access-Control-Allow-Origin"] = "*"
            resp.headers["Access-Control-Allow-Headers"] = "content-type, authorization, onp-offering, onp-card-revision"
            resp.headers["Access-Control-Expose-Headers"] = "onp-receipt, retry-after"
            return resp

        app = web.Application(middlewares=[cors])
        app.router.add_route("OPTIONS", "/{tail:.*}", lambda r: web.Response(status=204))
        app.router.add_get("/.well-known/open-node.json", self.well_known_card)
        app.router.add_get("/.well-known/jwks.json", self.jwks)
        app.router.add_get("/.well-known/onp-challenge/{token}", self.challenge)
        app.router.add_get("/onp/health", self.health)
        app.router.add_get("/onp/receipts/{rid}", self.get_receipt)
        app.router.add_get("/v1/models", self.models)
        app.router.add_post("/v1/chat/completions", self.chat)
        app.on_startup.append(self._open_session)
        app.on_cleanup.append(self._close_session)
        return app

    async def _open_session(self, _app):
        self.session = ClientSession(timeout=ClientTimeout(total=self.engine_timeout_s))

    async def _close_session(self, _app):
        if self.session:
            await self.session.close()
