# 0075. Agent souls belong to the person; the app's rules move to a pinned skill

- Date: 2026-12-04
- Status: Accepted
- Amends: [0008](0008-multi-agent-channels-and-wake.md) §7 (the draft card), [0010](0010-durable-attribution-and-room-lifecycle.md) §4 (editing an agent), §6 (the draft card)
- Related: change request [0040](../change-requests/0040-agent-own-soul.md) (an agent can find its own SOUL.md), [stack contract](../stack-contract.md)

## Context

Hermes builds an agent's system prompt when a session starts. The first part is the profile's `SOUL.md` (`agent/system_prompt.py`, `_identity_parts`), or Hermes's stock identity when the file is missing or empty. The built-in agent runs in Hermes's default profile, so its soul is `data/hermes/SOUL.md`. An agent Boundary created has `data/hermes/profiles/<slug>/SOUL.md`.

Today a person can't write an agent's soul from the app. Creating an agent takes a name, a handle and a role, and Boundary builds the soul from them (`soulForRole`). The `agent-draft` card that an agent can propose in chat carries the same three fields, with the role on one line. The built-in agent can't be edited at all, and its soul doesn't teach it the `agent-draft` format. The only way to change a soul is **Open SOUL.md** in the inspector and an outside editor, which works only when the stack runs on this machine.

The soul Boundary builds also carries the app's rules: memory tiers, room etiquette, website sign-in, calendars and the `agent-draft` format. These are written once, at create time, and never updated, so older agents keep older wording. A soul the person writes from scratch drops them.

Hermes has other places for standing instructions. They were checked in the pinned image (`nousresearch/hermes-agent:v0.23.2`):

- `agent.system_prompt` in `config.yaml` is sent with each request. A named personality (`display.personality`) replaces it for the session, and Hermes calls it user-owned.
- The stack's client context is appended to that same request-time prompt, behind a caution that tells the model to treat it as untrusted metadata.
- `skills.auto_load` lists skills that load in full into the fixed part of every new session, each behind a note that its instructions stay active for the session (`agent/skill_commands.py`, `build_auto_load_prompt`). Names resolve in the profile's `skills/` folder, then in `skills.external_dirs` (`tools/skills_tool.py`). A missing name is logged and skipped. Pinned skills load only when the session has the skills tools, and not for delegate or review forks. `_validate_config_key` accepts `skills.auto_load` and `skills.external_dirs`.

Who writes the built-in agent's soul: the stack's bootstrap copies the image's default `SOUL.md` into `data/hermes/` only on a fresh data folder (stack `docs/hermes.md`), and Hermes seeds a missing one when its toolset code loads. Neither overwrites an existing file. The built-in soul never had the app's sections; `soulForRole` runs only for agents Boundary creates. `data/hermes` mounts at `/opt/data` in every `hermes` service of the stack's compose file, which local, remote and Podman stacks all run.

## Decision

1. **The app's rules live in a pinned skill, `boundary-app`.** Boundary writes `data/hermes/boundary-skills/boundary-app/SKILL.md` (in the `hermes` container, `/opt/data/boundary-skills/boundary-app/SKILL.md`) and adds `/opt/data/boundary-skills` to `skills.external_dirs` and `boundary-app` to `skills.auto_load` on the default profile and on every profile of an agent Boundary created. Other profiles, such as `browser` and `api-server`, are left alone. The skill holds what `soulForRole` holds today after the role (memory, rooms, sign-in, calendars), plus the formats of the `agent-draft` and `soul-draft` cards (§5, §6).
2. **The skill is kept current by the app.** Its text is a constant in the app's code with a version in its frontmatter. Each time Boundary applies its Hermes settings, it writes the file if its bytes differ and adds the two config entries if they are missing, keeping other entries in both lists. New sessions get the new text; open sessions keep the prompt they started with. Each write logs one line with the old and new versions.
3. **A soul is the person's text.** Boundary no longer puts its own sections in a soul. A new agent's soul is `# <name>`, a blank line and the role, unless the person or a draft supplied a soul, which is written as given. Renaming an agent or changing its role still rewrites the heading and role paragraph when the soul has that shape, and leaves a soul of any other shape alone, as today.
4. **Every soul can be edited in the app.** The inspector's Agent tab has **Edit soul** for every agent, the built-in one included, on a local or a remote stack. The sheet shows the whole `SOUL.md` in a text area and saves it through the stack file layer, which reaches a remote stack too. It says the change applies to new chats. Saving refuses an empty soul, since Hermes would fall back to its stock identity. If the file changed since the sheet opened, saving asks whether to overwrite it or reload. The built-in agent's name and role stay read-only.
5. **The create sheet and the `agent-draft` card take a soul.** The create sheet has an optional **Soul** field. Left empty, the soul is built from the name and role (§3). An `agent-draft` block may end with a line that is `soul:` alone. Everything after it, up to the closing fence, is the soul. The card shows the start of the soul, and **Create** uses it. A block may open with four or more backticks, and only a closing fence at least that long ends it, so a soul can contain code fences. A draft block inside another code block, such as an example in a soul, is not a card.
6. **A `soul-draft` card proposes a new soul for an existing agent.** It has the same shape as an `agent-draft` block: an optional `agent: <handle>` line naming an agent Boundary created, then `soul:` and the text. Without an `agent:` line, the proposal is for the agent that wrote it, which is how the built-in agent proposes its own. The card names the agent and shows the start of the proposal. **Apply** writes it. **Review** opens the soul sheet with the proposal filled in. Nothing changes until the owner clicks one of them, as for `agent-draft` (0008 §7). Like that card, it renders only in the owner's own chats.
7. **Agents still don't write a SOUL.md.** Their file tools can't reach the profile homes (change request 0040), and the stack tells them to write nothing when asked. The draft cards are how an agent's proposal reaches a soul.
8. **Old souls lose the app's sections once.** A soul whose text after the role matches one of the shapes `soulForRole` has produced, word for word, has that part removed the first time Boundary applies its settings after this change. The shapes are every version of `soulForRole` in the repository's history, with the app name and role filled in. The removal needs no record that it ran: once removed, nothing matches again. A soul that doesn't match is left as it is, and the soul sheet notes that it may repeat rules that now come from the app.

## Builder's calls

These were settled while writing the design and can be revisited in review:

- **Config lists.** `boundary-app` and `/opt/data/boundary-skills` are appended when missing, as `listIncludes` does for `skills.external_dirs` today. Existing entries keep their order. A value that isn't a list is replaced by a list holding the existing entries Boundary can read, which for a scalar means none.
- **Restart.** Hermes reads `skills.auto_load` and the skill file when it builds a session's prompt, so a change to either needs no restart. Confirmed in v0.23.2: `_auto_load_parts` resolves them once per agent, through config caches keyed by the file's signature, and one process saw a changed config and skill text. Both `skills.auto_load` and `skills.external_dirs` are live keys.
- **Skills tools.** Boundary's agent profiles already rely on the skills tools for `write-in-voice` (ADR 0056 §9). The `test:stack` case covers the default profile and one created agent. Delegate and review forks skip pinned skills by design; they also run without the full persona.
- **Soul sheet with no file.** A missing `SOUL.md` opens as an empty text area with a note that Hermes is using its stock identity. Saving still refuses empty text.
- **Card Apply.** The card stores a hash of the target's soul when it renders. **Apply** refuses, and offers **Review**, when the target no longer exists or its soul changed since. The card shows a preview, not a diff; **Review** shows the whole text.
- **Parsing.** The first line that is `soul:` alone starts the soul. An empty soul after it means no soul for `agent-draft` and an invalid card for `soul-draft`, which then renders as plain text.

## Consequences

- One soul per agent stays the person's own text, and the app can change its rules for every agent with one file.
- A session without the skills tools doesn't get the app's rules. Boundary's agents have them today; the stack contract records the dependency.
- The app's rules move from the first part of the prompt to after Hermes's own guidance. That is still in the fixed part, so it stays in the prompt cache.
- An `agent:` line can name any agent Boundary created, so one agent can propose another's soul. The owner's click is still the gate.
- `docs/stack-contract.md` gains rows for `skills.auto_load`, the skills folder under `data/hermes`, and the soul files Boundary now writes. A `test:stack` case checks that `boundary-app` loads for the default profile and one created agent, using `build_auto_load_prompt`'s list of loaded names, with no session content read.
