"""/v1/models says what a marketplace needs to list the offering: price, context, longest reply,
features and where it is served (provider model document, schema 2.4)."""
import datetime

import pytest

from onp_node.config import build_card
from onp_node.server import model_entry


def entry(node=None, serving=None, pricing=None, model=None, details=None, model_id="org/model"):
    card = build_card({"node": {"id": "org.example.ai", "name": "E", "public_url": "https://ai.example.org", **(node or {})},
                       "serving": serving or {}, "pricing": pricing or {}, "model": {model_id: model or {}}},
                      [model_id], {model_id: details or {}})
    return card, model_entry(card["offerings"][0], card["node"])


def test_a_priced_model():
    _, m = entry(node={"locations": [{"region": "CA-QC", "site": "Montréal"}, {"region": "FI", "status": "planned"}]},
                 serving={"context_window": 32768, "max_output_tokens": 8192},
                 pricing={"currency": "USD", "input_per_mtok": 0.2, "output_per_mtok": 1.25, "schemes": ["prepaid"]},
                 model={"supports": ["tool_calls", "json_mode", "vision"], "quantization": "fp8"})
    assert (m["id"], m["object"], m["owned_by"]) == ("org/model", "model", "org.example.ai")
    assert m["hugging_face_id"] == "org/model" and m["quantization"] == "fp8"
    text, image = m["input_modalities"]
    assert text["supported_inputs"]["max_context_length"] == {"value": 32768, "unit": "token"}
    assert text["pricing"] == [{"type": "prompt", "unit": "token", "cost_usd": "0.0000002"}]
    assert image == {"type": "image"}
    out = m["output_modalities"][0]
    assert out["max_length"]["value"] == 8192 and out["streaming"] is True
    assert out["pricing"][0]["cost_usd"] == "0.00000125"
    assert {"tools", "response_format"} <= set(out["supported_parameters"])
    assert m["datacenters"] == [{"country_code": "CA", "region": "CA-QC"}]   # planned sites do not serve
    assert "is_free" not in m


def test_a_free_ollama_model():
    _, m = entry(model_id="gemma3:1b", details={"engine": "ollama", "quantization": "Q4_K_M"})
    assert m["is_free"] is True and m["quantization"] == "int4"
    assert m["input_modalities"][0]["pricing"][0]["cost_usd"] == "0"
    assert "hugging_face_id" not in m and "datacenters" not in m


@pytest.mark.parametrize("name,listed", [("Q8_0", "int8"), ("iq4_xs", "int4"), ("F16", "fp16"), ("bf16", "bf16"), ("Q5_K_M", None)])
def test_quantization_names(name, listed):
    assert entry(model={"quantization": name})[1].get("quantization") == listed


def test_prices_in_another_currency_are_left_out():
    _, m = entry(pricing={"currency": "EUR", "input_per_mtok": 1, "output_per_mtok": 2, "schemes": ["prepaid"]})
    assert "pricing" not in m["input_modalities"][0] and "pricing" not in m["output_modalities"][0]


def test_the_card_states_the_location_and_the_limit():
    card, _ = entry(node={"locations": [{"region": "FI", "checked": datetime.date(2026, 12, 17)}]}, serving={"max_concurrency": 2})
    assert card["node"]["locations"] == [{"basis": "claimed", "region": "FI", "checked": "2026-12-17"}]
    assert card["offerings"][0]["capacity"] == {"max_concurrency": 2}


@pytest.mark.parametrize("bad", [{"node": {"locations": [{"site": "Helsinki"}]}}, {"node": {"locations": [{"region": "Finland"}]}},
                                 {"serving": {"max_concurrency": 0}}, {"serving": {"max_concurrency": "2"}}])
def test_bad_settings_stop_the_start(bad):
    with pytest.raises(SystemExit):
        entry(**bad)
