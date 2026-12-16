# Reference node

A small, always-on OpenNodes node on its own server: Ollama serving one model, the Python Node Kit in front of it, Caddy for TLS. The project runs these so the verified tier always has key-less nodes to try; anyone can use the same files to run their own.

## Deploy

1. A fresh Ubuntu 24.04 server (2 vCPU / 4 GB runs a 1B model; 4 vCPU / 8 GB a 4B one, on CPU) and a DNS `A` record for your node host pointing at it, not proxied.
2. Copy this directory to the server (e.g. `/opt/onp-node`), then:
   ```bash
   cp .env.example .env    # set NODE_ID, NODE_HOST, MODEL, names, country
   ./setup.sh
   ```
   The node id must match the host by reversing it: `io.opennodes.helsinki` is served from `helsinki.opennodes.io`.
3. Register it with a registry. The kit serves the challenge itself, so run this on the server:
   ```bash
   docker compose exec node onp-node register https://registry.opennodes.io
   ```
   Stage A runs at registration (community tier). Stage B (verified tier) then runs on the registry's own schedule, within a day; it needs identity references for each model's artefact, which the registry admin captures from a deployment it trusts.

## Several models

`MODEL` takes a space-separated list; the kit offers every model Ollama lists, and Ollama keeps one in memory at a time. A model whose Ollama name contains a slash (e.g. `SpeakLeash/bielik-1.5b-v3.0-instruct:Q8_0`) is better added by hand under a plain local name than through `MODEL`, which would pull it again on every start. A local name is no Ollama library record, so name the weights in `node/data/onp-node.toml`: under `[model."bielik-1.5b-v3.0-instruct:latest"]` set `artifact = "ollama:SpeakLeash/bielik-1.5b-v3.0-instruct:Q8_0"`. Without it the kit writes `ollama:<local name>`, which no registry holds references for. Check its chat template too, since a template that doesn't match the tokenizer degrades answers without any error. SpeakLeash's Ollama uploads of Bielik 1.5B and 4.5B v3 used a Llama-3 template until 8 November 2026 and now ship ChatML ([speakleash/bielik-tools#55](https://github.com/speakleash/bielik-tools/issues/55)), so the upload works as it is. Our reference node still runs [models/bielik-1.5b-v3.Modelfile](models/bielik-1.5b-v3.Modelfile), the ChatML template we verified it with; the file also documents the commands for adding a model under a local name. Then restart the node and re-register; Stage B for a new or changed model needs a fresh reference capture first.

## Operate

- Logs: `docker compose logs -f node`
- Change the model: set `MODEL` in `.env`, remove `node/data/onp-node.toml` so the card is regenerated, `docker compose up -d --build`, then register again.
- The signing key and card revision live in `node/data/`; keep that directory across rebuilds.
- `node/data/onp-node.toml` is written once, at the first start. To give an older node the limits a new one gets, add `max_concurrency = 2` under `[serving]` and `locations = [{ region = "FI" }]` under `[node]`, name the weights (see *Several models*), then rebuild and register again: the card changes.
