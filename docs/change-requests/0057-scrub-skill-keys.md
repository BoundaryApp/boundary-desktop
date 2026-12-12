# 0057 · Scrub keys saved through the secret prompt from tool output

**Serves:** asking the user for an integration's key through a skill (the `secret` server request; see the [stack contract](../stack-contract.md)).
**Status:** draft, not sent

## Background

Checked against Hermes v0.23.2 (`nousresearch/hermes-agent:v0.23.2`, read-only, `docker exec` and `grep` under `/opt/hermes`), and by running the dashboard dispatcher (`tui_gateway.server`) with a fake model in a temporary Hermes home inside the container.

When the agent loads a skill whose `required_environment_variables` names a variable that isn't set, Hermes sends the client a `secret` request (`secret_cb` in `tui_gateway/agent_callbacks.py`). The answer is saved to the profile `.env` by `save_env_value_secure` (`hermes_cli/config.py`, through `save_provider_env_credential`). The model only learns whether it was saved, and `register_env_passthrough` (`tools/env_passthrough.py`) gives the variable to the agent's terminal.

Tool output is then scrubbed in two ways. Shape-based redaction (`agent/redact.py`) masks known key formats and `NAME=value` assignments. Exact-value redaction (`agent/redact_secret_sources.py`, `publish_secret_source_values` and `redact_secret_source_values`) covers only values applied from external secret sources such as Bitwarden and 1Password. Values in the profile `.env` are not published to it.

So a key with no vendor prefix comes back whole. In the run above, the skill's key was answered through the `secret` request, and the fake model then called `terminal`:

- `echo KEYIS:$BOUNDARY_CONTRACT_KEY` with the key `sk-contract-…`: the tool result held `KEYIS:sk-con...Q7f3`, masked by shape.
- The same command with a 24-character key with no prefix: the tool result held the whole key.
- `env | grep BOUNDARY_CONTRACT`: masked as `BOUNDARY_CONTRACT_KEY=***` in both runs.

The model can then repeat the key in its reply, in memory or in a file it writes.

## R1 · Scrub values saved through the secret prompt by exact value

**Why:** the card tells the user the model never sees the key. Today that holds only until the agent's code prints the variable, which a debugging agent does often by accident.

**Ask:** register a value saved through the secret prompt for exact-value redaction in that profile's home, the way external secret-source values are, at the moment it is saved and again when the profile's `.env` is loaded. One way: publish the `.env` values of variables that some skill in the profile declares in `required_environment_variables` or `setup.collect_secrets`. Values that are too short or too common to scrub safely can follow the rules `_worth_registering` already applies.

**Acceptance:** after a key is saved through the `secret` request, a `terminal` call that prints the variable returns a tool result without the key, for a key with no vendor prefix. The same holds after a gateway restart, which loads the key from `.env`. A test drives this through the dispatcher with a fake model, not only by calling the redaction function.

**Boundary fallback:** none. The card's note ("The model only learns whether it was saved") stays as it is, and Boundary's users are told that code the agent runs can print a skill's key.

**Priority:** Wanted.

## Not asked

Exact-value scrubbing can't stop code that changes the key before printing it: in the same run, `printf %s "$KEY" | rev` returned the reversed key. Keeping a key from a misbehaving agent needs the key outside the agent's processes (an MCP server or a proxy that adds it to requests). That's a Boundary design question first. It may lead to a later request.
