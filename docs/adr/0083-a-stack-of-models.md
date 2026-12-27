# 0083. Inference is a stack of models; providers are connections

- Date: 2026-12-11
- Status: Accepted
- Parent: [0047](0047-confidential-provider-pools.md)
- Amends: [0047](0047-confidential-provider-pools.md) §1 (where the Confidential providers card sits)
- Related: [0033](0033-inference-chains.md), [0043](0043-circles-live-in-the-chat.md), [0069](0069-inspector-closed-by-default.md), [0074](0074-a-slot-for-each-catalog-provider.md), [0081](0081-boundary-zones.md)
- Visuals: [inference stack UX study](../inference-stack-ux-study/spec.md) and its [prototype](../inference-stack-ux-study/prototype.html)

## Context

The Inference screen is one column holding four kinds of thing: the Chat stack, Model sources (Local, OpenRouter, catalog slots, Confidential providers), what this Mac shares, and what Circles offer. Stack rows are labelled by source first ("OpenRouter · deepseek-v4.1-flash"), so the model is the second thing a user reads. A confidential pool is a rung whose panel lists providers in ranked order with their own settings, which reads as a stack inside the stack. Price and who can read prompts sit away from the row they apply to, and adding a model means scrolling to Model sources and back.

The stored chain already has the shape the user thinks in. An `InferenceChainEntry` is a route (`slot`, plus `peer` for a shared model) and a `modelId`; a confidential entry's `modelId` is a canonical model id. Nothing in the router or the stored chain needs to change for the screen to lead with the model.

## Decision

1. **The stack is drawn as a list of models.** Each row leads with the model's name. Its route is a pill: the route's name, preceded by the ADR 0081 zone ring for that route, with the estimated cost of a turn under it. A confidential pool is one row for its model, labelled **Confidential** with its provider count, and its providers are details in the row's panel rather than rows of their own.
2. **Inference has four tabs, with details in the inspector.** **Stack** holds the ordered rows. **Models** lists every model the user can add, once per model, with a pill per route; adding asks which route. **Connections** holds the accounts and servers that supply models, grouped by zone: the local runtime, the confidential providers with the pool rules, and OpenRouter with the catalog slots. This moves ADR 0047 §1's **Confidential providers** card from Model sources to Connections. **Sharing** holds what this Mac shares and the people in the user's Circles. Selecting any row opens the inspector panel, which starts closed (0069).
3. **A provider can be excluded for one confidential model, in Pool settings.** Pool settings gain a list of excluded provider ids per canonical model id, beside the lowest level, precision and private-project rules. The router drops an excluded provider for that model before ranking, so every stack (app, project, chat) skips it. **Who serves it** has a switch per added provider, and **Pool settings** on Connections lists each exclusion so it can be undone there. An excluded provider is listed as can't serve with the reason **Excluded for this model**, after **Not added** and before the other reasons. Excluding every provider is allowed; the row is then skipped like any pool nobody serves.

   The exclusion isn't a field on the stack entry. A field there would change how every level saves its stack, would let one model appear twice with different provider lists (which **Also available**'s one-route-per-model rule and the Models tab's **In stack** assume can't happen), and would hide the exclusion from Connections, where providers are managed. Not offering it at all leaves removing a provider in Connections, which drops it for every model. The cost of Pool settings is that the exclusion is the same in every stack and project, so the switch says so. A project-level override could come later, as a private project already has its own floor.

## Not decided here

- **One model across routes.** Showing a model once with several routes needs to know that OpenRouter's, a local runtime's or a member's id names the same model as a canonical id. The confidential catalog maps canonical ids to confidential providers only. One option is optional aliases on the catalog's canonical models, read by the Models tab; until something is chosen, an unmapped id is its own model.

## Consequences

- The change is in the renderer. The stored chain, the router and the stack contract are unchanged by decisions 1 and 2.
- Decision 3 adds `excludedProviders` to the stored pool settings, read by main's ranking (0047 §7). A settings file without it reads as no exclusions. The stored chain stays unchanged.
- Links that land on Inference (`openInference`) choose a tab and a panel instead of scrolling.
- The project inspector's stack, a chat's own stack and the composer chip move to the same row and pill, so a model looks the same at every level.
- "Pool" stops appearing in the stack's labels. It stays in the help page and in code.
