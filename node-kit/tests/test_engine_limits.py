"""What a client gets when its request cannot be served as asked: its own mistakes with the engine's
status (not a 502), an over-long prompt refused instead of silently cut, and a bounded queue."""
import asyncio
import json
import sys
import unittest
from pathlib import Path

from aiohttp import web, ClientSession
from aiohttp.test_utils import TestServer

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from onp_node.config import build_card  # noqa: E402
from onp_node.jws import generate_private_key  # noqa: E402
from onp_node.server import NodeKitServer, _ollama_messages  # noqa: E402

WINDOW = 1000


class FakeOllama:
    """One token per word. /v1 cuts an over-long prompt and answers 200, as Ollama does; /api/chat
    refuses it when told `truncate: false`."""

    def __init__(self):
        self.v1, self.counted = [], []
        self.hold = None          # an Event: chat requests wait for it
        self.active = self.peak = 0
        self.fail = None          # (status, text, headers) to answer /v1 with

    @staticmethod
    def tokens(messages):
        return sum(len(m["content"].split()) for m in messages if isinstance(m["content"], str))

    async def api_chat(self, req):
        body = await req.json()
        self.counted.append(body)
        n = self.tokens(body["messages"])
        if n > WINDOW and body.get("truncate") is False:
            return web.json_response({"error": f"request ({n} tokens) exceeds the available context size ({WINDOW} tokens), "
                                               f"try increasing it"}, status=400)
        return web.json_response({"message": {"role": "assistant", "content": "x"}, "prompt_eval_count": min(n, WINDOW)})

    async def chat(self, req):
        self.raw = await req.read()
        body = json.loads(self.raw)
        self.v1.append(body)
        if self.fail:
            status, text, headers = self.fail
            return web.Response(status=status, text=text, headers=headers)
        if not isinstance(body["messages"], list):
            return web.json_response({"error": {"message": "cannot unmarshal string", "type": "invalid_request_error"}}, status=400)
        self.active += 1
        self.peak = max(self.peak, self.active)
        try:
            if self.hold:
                await self.hold.wait()
        finally:
            self.active -= 1
        n = min(self.tokens(body["messages"]), WINDOW // 2)
        return web.json_response({"choices": [{"message": {"role": "assistant", "content": "ok"}, "finish_reason": "stop"}],
                                  "usage": {"prompt_tokens": n, "completion_tokens": 1, "total_tokens": n + 1}})

    def app(self):
        app = web.Application()
        app.router.add_post("/api/chat", self.api_chat)
        app.router.add_post("/v1/chat/completions", self.chat)
        return app


class EngineLimits(unittest.IsolatedAsyncioTestCase):
    async def start(self, **kit):
        self.engine = FakeOllama()
        engine = TestServer(self.engine.app())
        await engine.start_server()
        self.addAsyncCleanup(engine.close)
        base = f"http://127.0.0.1:{engine.port}/v1"
        card = build_card({"node": {"id": "org.example.ai", "name": "Example", "public_url": "https://ai.example.org"},
                           "serving": {"context_window": WINDOW, "max_output_tokens": 200}}, ["m"])
        self.kit = NodeKitServer(card, generate_private_key(), base, **{"ollama": True, **kit})
        server = TestServer(self.kit.build_app())
        await server.start_server()
        self.addAsyncCleanup(server.close)
        self.http = ClientSession()
        self.addAsyncCleanup(self.http.close)
        self.url = f"http://127.0.0.1:{server.port}/v1/chat/completions"

    async def ask(self, content="hello", **extra):
        data = extra.pop("data", None) or json.dumps({"model": "m", "messages": [{"role": "user", "content": content}], **extra})
        async with self.http.post(self.url, data=data) as r:
            return r.status, json.loads(await r.text()), r.headers

    # -- whose error it is
    async def test_the_engines_400_is_the_clients(self):
        await self.start()
        status, body, _ = await self.ask(data=json.dumps({"model": "m", "messages": "not a list"}))
        self.assertEqual((status, body["title"], body["detail"]), (400, "invalid-request", "cannot unmarshal string"))
        self.assertEqual(body["error"]["message"], "cannot unmarshal string")   # where OpenAI clients look

    async def test_engine_statuses(self):
        await self.start()
        for engine, expected in ((413, 413), (422, 422), (429, 429), (401, 502), (404, 502), (500, 502), (503, 502)):
            self.engine.fail = (engine, "why", {"retry-after": "7"})
            status, body, headers = await self.ask(max_tokens=5)
            self.assertEqual(status, expected, engine)
            self.assertIn("why", body["detail"])
            self.assertEqual(headers.get("retry-after"), "7" if expected != 502 else None)

    async def test_a_body_that_is_no_json_object(self):
        await self.start()
        for data in ("[1]", "{", b"\xff\xfe"):
            self.assertEqual((await self.ask(data=data))[0], 400, data)
        self.assertEqual((await self.ask(data='{"model": ["m"]}'))[0], 404)

    # -- over-long prompts
    async def test_an_overlong_prompt_is_refused_with_the_limit(self):
        await self.start()
        for stream in (False, True):
            status, body, _ = await self.ask("word " * 1500, max_tokens=10, stream=stream)
            self.assertEqual((status, body["title"]), (400, "context-length-exceeded"))
            self.assertIn("maximum context length is 1000 tokens", body["detail"])
            self.assertIn("resulted in 1500 tokens", body["detail"])
        self.assertEqual(self.engine.v1, [], "the engine must not be asked to answer half a prompt")

    async def test_a_negative_limit_does_not_skip_the_check(self):
        await self.start()
        self.assertEqual((await self.ask("word " * 1500, max_tokens=-1))[0], 400)

    async def test_a_long_prompt_that_fits_goes_through_unchanged(self):
        await self.start()
        sent = json.dumps({"max_tokens": 50, "messages": [{"role": "user", "content": "word " * 900}], "model": "m"}, indent=1)
        self.assertEqual((await self.ask(data=sent))[0], 200)
        self.assertEqual(len(self.engine.counted), 1)
        self.assertEqual(self.engine.raw, sent.encode(), "byte for byte")

    async def test_a_short_prompt_is_not_counted(self):
        await self.start()
        self.assertEqual((await self.ask(max_tokens=20))[0], 200)
        self.assertEqual((self.engine.counted, self.engine.v1[0]["max_tokens"]), ([], 20))

    async def test_a_reply_is_capped_at_the_room_left(self):
        await self.start()
        await self.ask("word " * 900, max_tokens=500)     # 900 + 500 would run past the window
        self.assertEqual(self.engine.v1[-1]["max_tokens"], 100)
        await self.ask("word " * 900)                      # no limit asked: the same
        self.assertEqual(self.engine.v1[-1]["max_tokens"], 100)
        await self.ask("hello", max_completion_tokens=5)   # Ollama itself ignores this one
        self.assertEqual(self.engine.v1[-1]["max_tokens"], 5)
        await self.ask("hello")                            # never below the declared maximum for a short one
        self.assertGreaterEqual(self.engine.v1[-1]["max_tokens"], 200)

    async def test_other_engines_get_the_request_as_it_came(self):
        await self.start(ollama=False)
        self.assertEqual((await self.ask("word " * 1500))[0], 200)
        self.assertEqual(self.engine.counted, [])
        self.assertNotIn("max_tokens", self.engine.v1[0])

    def test_openai_messages_for_ollama(self):
        self.assertEqual(_ollama_messages([
            {"role": "user", "content": [{"type": "text", "text": "what is it?"},
                                         {"type": "image_url", "image_url": {"url": "data:image/png;base64,QUJD"}}]},
            {"role": "assistant", "content": None, "tool_calls": [
                {"id": "1", "type": "function", "function": {"name": "look", "arguments": "{\"x\": 1}"}}]},
        ]), [{"role": "user", "content": "what is it?"},
             {"role": "user", "content": "", "images": ["QUJD"]},
             {"role": "assistant", "content": "", "tool_calls": [{"function": {"name": "look", "arguments": {"x": 1}}}]}])

    # -- the queue
    async def test_the_queue_is_bounded(self):
        await self.start(max_concurrency=2, max_waiting=6)
        self.engine.hold = asyncio.Event()
        asks = [asyncio.create_task(self.ask(max_tokens=5)) for _ in range(8)]   # a registry's largest burst
        while self.kit.waiting < 6:
            await asyncio.sleep(0.01)
        status, body, headers = await self.ask(max_tokens=5)
        self.assertEqual((status, body["title"], headers["retry-after"]), (429, "rate-limited", "5"))
        self.engine.hold.set()
        self.assertEqual([r[0] for r in await asyncio.gather(*asks)], [200] * 8)
        self.assertEqual(self.engine.peak, 2)
        self.assertEqual((await self.ask(max_tokens=5))[0], 200, "slots are given back")

    async def test_a_failed_request_gives_its_slot_back(self):
        await self.start(max_concurrency=1, max_waiting=0)
        self.engine.fail = (500, "boom", None)
        for _ in range(3):
            self.assertEqual((await self.ask(max_tokens=5))[0], 502)

    async def test_no_limit_unless_configured(self):
        await self.start()
        self.engine.hold = asyncio.Event()
        asks = [asyncio.create_task(self.ask(max_tokens=5)) for _ in range(20)]
        while self.engine.active < 20:
            await asyncio.sleep(0.01)
        self.engine.hold.set()
        self.assertEqual({r[0] for r in await asyncio.gather(*asks)}, {200})


if __name__ == "__main__":
    unittest.main()
