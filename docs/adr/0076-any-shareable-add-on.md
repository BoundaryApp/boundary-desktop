# 0076. Any add-on with a share block can be shared with a Circle

- Date: 2026-12-06
- Status: Proposed · would amend 0072 §6, §8
- Parent: [0072](0072-sharing-connected-instances.md)
- Related: [0048](0048-sharing-a-service-with-a-circle.md), [change request 0044](../change-requests/0044-shareable-addon-instances.md), [change request 0051](../change-requests/0051-addon-instances-any-number.md) R3, [change request 0052](../change-requests/0052-shared-actual-budget-endpoint.md), [shared services spec](../shared-services-ux-study/spec.md), [click-through](../shared-services-ux-study/shared-add-ons.html)

## Context

ADR 0072 made a shared service one instance of an add-on and let the add-on's manifest describe how it is shared. Boundary still built sharing for one add-on at a time: Twenty first, then a separate path for Actual's budgets, each with its own ids, key commands, member registry and page panel. Stack v0.3.21 describes sharing completely in each manifest's `share` block, registers a shared instance of any add-on that has one through `addon.sh connect --endpoint`, and serves Vikunja instances with member keys. Code that names each add-on would have to be written again for Vikunja, and again for whatever replaces Actual or Twenty.

## Decision

1. **Boundary reads sharing from the manifest.** For add-on `A` and instance `S` the service id is `A.S`, as 0072 §1 set. Everything else comes from `addon.sh list --json` and `addon.sh instances A --json`:

   | Question | Answer, from the manifest |
   | --- | --- |
   | Can it be shared? | `A` has a `share` block |
   | Levels offered | `share.levels` (`read`, `write`) |
   | What the gateway passes | `share.forward` |
   | Member's own key | `share.memberKeys`, when the instance is local or Boundary holds the owner's sign-in: credential `member`, made with the `memberKeys.create` command |
   | Otherwise | credential `instance`: `addon.sh secret A --instance S --level ro\|rw` |
   | Where calls go | the instance's `urls[ro\|rw]` |
   | Readying before an offer | only when `share.listen` exists: listeners on, and `share: "rw"` for a write grant |
   | Handing keys to members | `share.handout` |
   | The member's entry name | `instances.name` (`crm-{slug}`, `budget-{slug}`, `todos-{slug}`) |
   | Member registers it | `addon.sh connect A --instance <slug> --endpoint <url>` with `ro`, `rw`, and, for a write grant, `bind` |

   An add-on whose `share` block has neither `memberKeys` nor `auth` has no credential Boundary can use, and isn't offered.
2. **A little stays per add-on, in Boundary's add-on catalog.** The noun shown on the page (`workspace`, `budget`, `list`), the owner sign-in fields for a remote instance with `memberKeys` (Twenty's email and password, Vikunja's username and password), and, until the stack names it ([change request 0053](../change-requests/0053-standard-share-listener-setting.md)), the setting that turns listeners on (Actual's `host_ports`). A new add-on with a `share` block needs one catalog line, its noun.
3. **A write share binds the same profiles for any add-on.** The member's registration for a write grant passes `bind: { default: 'rw', browser: 'rw', 'api-server': 'ro' }`, the profiles an owner's own instance gets at `rw`. Without `bind` the stack registers the read key.
4. **Members keep write when the provider lowers their own access.** On an add-on with listeners, the provider changing their own agent's access to an instance shared for writing re-readies it (`share: "rw"`) instead of cutting members off. The share sheet already said the provider's own agent can then write through its terminal.
5. **Twenty moves onto the same path.** Its ids, copy, owner sign-in, member keys and handout don't change; they are now read from its manifest instead of written for it.
6. **One panel on every add-on page.** **Shared with Circles** on each instance row and **From your Circles** below them are the same component for every add-on, filtered by add-on, with the catalog's noun as the only wording that differs.
7. **A member needs a stack that can register the add-on by endpoint.** For an add-on with `share.auth`, that is a stack whose `scripts/lib/addon_manifest.py` has `ENDPOINT_SECRETS` (v0.3.21). On an older stack **Use in my agent** says "Using a shared {noun} needs a newer agent stack." and registers nothing.

## Consequences

- Actual budgets and Vikunja lists become shareable with no code that names them, beyond their catalog lines.
- The wire format doesn't change. An older build drops offers for add-ons it doesn't know, as it dropped unknown kinds before.
- A Vikunja store on another server has no `instance` credential, so its owner signs in before it is shared: the share sheet asks for the catalog's owner fields, checks them by listing keys there, and keeps them on the provider's Mac. Twenty, which can fall back on a workspace's own keys, still makes the sign-in optional.
- A shared instance never appears among the member's own instances of that add-on, and can't be shared on.
- `docs/stack-contract.md` gains rows for `list --json`'s `share` and `instances.name`, and the `ENDPOINT_SECRETS` marker.
