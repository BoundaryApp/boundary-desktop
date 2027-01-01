# 0074. A slot for each catalog provider

- Date: 2026-11-24
- Status: Proposed
- Parent: [0033](0033-inference-chains.md)
- Amends: [0015](0015-inference-provider-slots.md) §1, [0033](0033-inference-chains.md) §1, §4
- Amended by: [0033](0033-inference-chains.md) §5, 2026-12-30 (a one-entry cloud chain goes through the router where the stack can call this computer, so §6's direct path applies only where it can't)
- Related: [0026](0026-model-key-lives-in-proxy-memory.md) (the key lives in proxy memory), [0017](0017-project-inference-pin.md) (project pin), [provider sign-up spec](../provider-signup-ux-study/spec.md)

## Context

The slot set is closed: `local`, `openrouter` and `infrastructure` (0015 §1, 0033 §1). Provider sign-up connects further inference providers from a catalog of providers Boundary knows, each with a base URL, a models path and a default model. A person who connects two of them expects both to stay usable, in the app default and in its fallbacks, which needs a slot for each.

What the code does today, checked in source:

- A one-entry chain is pushed to `llm-proxy` as `{url, api_key}` and nothing else (`pushLlmProxyUpstream`, `src/main/services/assistant/llmProxyAdmin.ts:132`). The proxy, when a key is configured, replaces the request's `Authorization` header with `Bearer <key>` (`compose/llm-proxy/proxy.py:586` in the stack checkout). A provider that wants another header or scheme works only through the host-side router (0033 §5), which serves chains of more than one usable entry.
- The router holds OpenRouter's key in memory. A chain entry that names any other slot has nothing to resolve a key from.

## Decision

1. **A catalog provider has one slot, `provider:<catalogId>`.** `catalogId` matches `/^[a-z][a-z0-9-]{1,30}$/`. This adds an open family of slots to the closed set of 0015 §1 and an open family of chain entries to 0033 §1. Slots persisted before this change keep their ids and values; the store needs no migration for them.
2. **An id never changes once shipped.** It is persisted in slots, chains, pins and overrides. A provider that changes its name or URL keeps its id.
3. **The catalog is the only source of catalog slot ids.** The main process accepts a `provider:` id only when the catalog lists it. The onboarding handlers refuse any other id, including `provider:evil` or `__proto__`, with `Unknown model source.` Elsewhere the existing rules answer: a `provider:` id the catalog doesn't list is dropped from a chain's fallbacks when they are saved, a project pin on it is refused with `Invalid inference mode.`, and a chat override on it is refused with `That provider is not connected.`
4. **Catalog slots are visible in chat choices.** They appear in the app default, project pin and chat override pickers beside `local` and `openrouter`. `infrastructure` stays hidden (0015 §3).
5. **Catalog slots are not private.** The privacy lock (0033 §4) treats them as it treats OpenRouter: a chain stops at the first entry that is not private, and a privacy-locked project refuses a send whose chain has no private entry. Only `local` is private. A per-entry private flag waits for a provider that offers confidential inference ([0047](0047-confidential-provider-pools.md)).
6. **Catalog entries use bearer auth and no extra headers.** A catalog entry holds `authScheme: 'bearer'` and no `extraHeaders`, and catalog validation rejects anything else. A one-entry chain then goes straight to `llm-proxy` as `{url, apiKey}`, which sends `Authorization: Bearer <key>`, and the router is not needed for it.
7. **The router holds each provider's key in memory.** For chains of more than one usable entry, the router resolves a catalog entry's base URL and key from the slot and keeps the key in memory under 0026's rules. Keys are stored with `encryptToBase64` as OpenRouter's is. The renderer only ever receives `secretPreview`.
8. **The default order after a clear is `local`, `openrouter`, catalog slots in catalog order, then `infrastructure`.** Clearing the app default's slot moves the default to the first configured slot in that order. Chats and pins on the cleared slot are cleared as they are for OpenRouter (0015 consequences).
9. **An id that leaves the catalog reads as not configured.** A slot, chain entry, pin or override naming a catalog id the catalog no longer lists resolves to `slot-not-configured`, never an error. The entry is dropped from fallbacks on the next save and skipped meanwhile, as 0033 §10 skips a stale entry.

## Consequences

- Guest agents and every chat level (app default, project pin, chat override) accept catalog slots, because they read the same slot ids.
- Moving a chat into a privacy-locked project while it uses a catalog slot treats the chat as cloud, as for OpenRouter.
- A provider that needs another auth scheme or extra headers can't join the catalog until either the router serves one-entry chains for it, or `llm-proxy` accepts per-route headers. The second is a change request candidate; neither is part of this change.
- A chain with a catalog entry first and a one-entry fallback to `local` still routes through the router, as any chain of more than one usable entry does. Closing Boundary stops it, as 0033's consequences describe for OpenRouter.
- The catalog's base URLs, models paths and default models come from each provider's public API documentation, with the date read in a comment beside the entry.
