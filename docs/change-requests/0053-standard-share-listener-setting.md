# 0053 · The share block names the setting that turns its listeners on

**Serves:** [ADR 0076](../adr/0076-any-shareable-add-on.md) §2 and the [shared services spec](../shared-services-ux-study/spec.md); follows [CR 0026](0026-actual-budgets-per-person.md) round 8 and [CR 0052](0052-shared-actual-budget-endpoint.md).
**Status:** draft, not sent

## Background

Checked against stack v0.3.21 (`3690a8a`).

Boundary now shares an instance of any add-on from its manifest's `share` block (ADR 0076). One thing it can't read there: for an add-on whose `share` has `listen`, which setting turns those listeners on. For Actual it is `host_ports` (`addon.sh configure actual '{"host_ports": true}'`, then `enable`), which owns `ACTUAL_HOST_PORTS_ENABLED`, the gate on the `budget-share` compose profile. Nothing in `share` points at it, so Boundary keeps `host_ports` in its own catalog line for Actual. A second add-on with listeners would need another line and a Boundary release before it could be shared.

## R1 · Name the listeners' setting

**Why:** Boundary turns listeners on before the first share of an instance and off after the last one ends. Reading the setting from the manifest lets a new add-on with listeners be shared with no Boundary change.

**Ask:** an add-on whose `share` has `listen` names the boolean add-on setting that turns its listeners on, and `addon.sh list --json` prints it with the rest of `share`. Either a key in `share` (for example `share.listen.setting: "host_ports"`) or one setting name every such add-on uses. The manifest check refuses a `listen` without it, or a name that isn't a boolean setting of that add-on.

**Acceptance:** on a stack with this, Actual's `list --json` entry gives `host_ports` through the chosen field, and an add-on fixture with `listen` and no setting fails `addon_manifest.py`'s validation.

**Boundary fallback:** the catalog line (`listenersSetting: 'host_ports'` on Actual's entry). An add-on with `listen` and neither the field nor a catalog line isn't offered for sharing.
