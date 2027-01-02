# 06 — OpenNodes for Canada (one-page brief)

*December 2026; call status updated 2 January 2027. Web version: https://opennodes.io/ca · Version française : [06-canada-brief.fr.md](06-canada-brief.fr.md)*

## In one paragraph

OpenNodes is an open protocol (ONP, CC-BY-4.0) and an open-source registry (Apache-2.0) for **finding and verifying AI inference endpoints**. Each provider publishes a signed self-description (who operates it, in which country, which model, at what price, under which data policy); registries check those claims automatically; clients call the provider directly, so **OpenNodes is never in the data path**. For Canada, the registry records **where each provider serves from**, with the evidence for it, and clients can filter and route to Canadian serving only.

## The Canadian problem it addresses

"Canadian" can mean a Canadian company, a model built in Canada, or a model **served from a data centre in Canada**, and these often differ. A Canadian developer's hosted API can run in a US cloud region; a model offered in a Canadian cloud region can be processed in another country through cross-region routing. Buyers who need processing in Canada, including applicants to the AI Compute Access Fund, whose rate depends on the provider, have had no open way to tell these apart.

## Where models run in Canada

A curated seed of serving sites in Canada (hyperscaler regions, Canadian-owned clouds and GPU providers, Canadian inference services), each with the models it serves in-region and an evidence level: **claimed** (provider statements, press), **documented** (the provider's own dated pages), **measured** (the registry's probes) or **attested** (a signed card). Models reached only through cross-region routing are not listed. Map: https://registry.opennodes.io/#/where · data: `/v0/locations?country=CA` (JSON, CSV, GeoJSON). Corrections by pull request to `impl/packages/registry/src/data/locations-ca.json`.

## AI Compute Access Fund: the short version

From ISED's program guide (version of 26 November 2026; the guide prevails):

- **Up to 80%** of eligible compute costs from a **sovereign** provider (infrastructure, data processing and storage in Canada; incorporated in Canada; Canadian-owned; governance and decision-making in Canada); **up to 50%** from a **Canadian-based** provider (the first three); **nothing** for compute outside Canada. The rate follows the provider; providers may be mixed; total government assistance is capped at 100% of eligible costs.
- Applicants: organizations in Canada with fewer than 500 FTE developing AI products (section 1.2 of the guide has the full criteria). Inference is eligible. Projects of $100K–$5M ending by 31 March 2030; one application per business number.
- Health and life sciences call: Statements of Interest closed on **17 December 2026**; full applications, by ISED's invitation only, close on **4 January 2027, 11:59 p.m. ET**. No next call has been announced; ISED announces calls on its program page, with a sign-up for notices.
- Not eligible, among others: GST/HST, prepayment beyond the agreement, interest, support plans, legal fees, fines, data migration other than to a sovereign provider, self-supplied compute. No success or contingency fees for obtaining the funding.
- **Open questions** the guide does not settle: per-token pricing as a service contract; a router or reseller as the provider; a router's fee. Until ISED answers, assume a direct contract with the provider that operates the infrastructure.

OpenNodes helps with the map and its sources, the `jurisdiction=ca` filter and the `auto-ca` model name, and signed per-response receipts from Node Kit nodes. It does not decide eligibility and is not affiliated with ISED. Sources: https://ised-isde.canada.ca/site/ised/en/canadian-sovereign-ai-compute-strategy/ai-compute-access-fund (program page, program guide, application guide).

## Agents: where their memory lives

Inference can be stateless; an agent's memory is stored by design. Before an agent's memory goes to a provider, ask: where stored content is kept; **where backups and replicas are kept** (the usual cross-border gap); how deletion works and how long it takes, backups included; encryption at rest and who holds the keys; how tenants are isolated; whether stored content is used for training. Treat content read back from memory as untrusted input (memory poisoning). Memory stores are not in the registry yet; a **memory listing type is planned** for the protocol.

## How it maps to Canadian requirements

| Need | How ONP addresses it | Status |
|---|---|---|
| Know where personal information goes (PIPEDA; Quebec's Law 25 assessments before transfers outside Quebec) | Metadata-only discovery; each listing shows where it serves, with evidence and source | Live |
| Choose providers by jurisdiction | Declared operator country plus a server-front check; Canada filter in search, advisor, MCP tools, gateway (`onp/auto-ca`) and Ollama router (`auto-ca`) | Live as a declaration with a check; proof of residency needs attestations (planned) |
| Personal information only to trusted operators | Trusted pool (EU/EEA and Canada by default): declared country, passing server check, verified tier, declared lineage, no retention, no training | Live; hosted pool empty until a verified node qualifies |
| Model origin policies | Declared lineage; `exclude_lineage`, `lineage=declared` | Live |
| Government data (Protected B and similar) | Evidence of where a provider serves; accreditation stays with the department | Evidence only |
| Auditability of use and cost | Signed receipts per response (Node Kit nodes) | Live for Node Kit nodes |
| Agent memory residency | Memory listings: location, backups, deletion, keys | Planned |

OpenNodes does not certify compliance with PIPEDA, Law 25 or any federal policy.

## Status and next

Hosted registry at https://registry.opennodes.io with about 10,000 imported offerings (unverified until claimed) and curated serving-site seeds for Canada, Europe and the world. Next: memory listings and attestations in the protocol; Canadian operators listing their own nodes with signed cards so they are measured, not just claimed. Contact: operators@opennodes.io
