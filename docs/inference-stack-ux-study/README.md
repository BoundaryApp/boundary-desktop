# Inference stack UX study

A click-through that rethinks the Inference screen around one idea: the user builds a stack of models, and where each model's requests go is a property of the row, shown as a pill with its zone ring and the cost of a typical turn. Providers move to a **Connections** tab as accounts that supply models, and a confidential pool becomes one model row whose providers are listed in its panel.

| File                             | Role                                                                                                  |
| -------------------------------- | ----------------------------------------------------------------------------------------------------- |
| [spec.md](spec.md)               | Living spec: decisions, phases and acceptance criteria                                                |
| [prototype.html](prototype.html) | Click-through with two layouts, two ways to draw a confidential model, and a sketch of today's screen |

Open `prototype.html` in a browser. The numbered steps walk the flows; the arrow keys move between them. The controls along the top switch between today's screen, layout A (tabs with the inspector panel) and layout B (stack on the left, model sources on the right), and between drawing a confidential model as one routed row or as a nested group.

Prices for Qwen 3.8 27B and DeepSeek V4.1 Flash at Prem and NEAR AI are the figures in [ADR 0047](../adr/0047-confidential-provider-pools.md). Other prices, balances, limits and the turn profile (8K input, 800 output) are made up.

Layout A with the confidential model as one routed row was chosen on 11 December 2026; the decisions are in [ADR 0083](../adr/0083-a-stack-of-models.md). The pills use the zone rings from [ADR 0081](../adr/0081-boundary-zones.md). Layout B and the nested group stay in the prototype as the alternatives considered.

It builds on the [inference UX study](../inference-ux-study/README.md) and the [confidential inference UX study](../confidential-inference-ux-study/README.md).
