# 0088. Deleting an agent

- Date: 2026-12-28
- Status: Proposed
- Parent: [0010](0010-durable-attribution-and-room-lifecycle.md)
- Related: [0007](0007-multi-agent-dms-and-roster.md), [0023](0023-chat-types-and-hermes-home.md), [0031](0031-checks-on-the-stack-contract-and-drift.md)

## Context

Boundary could create an agent and not delete one. An unwanted agent stayed in every list, and Hermes kept its profile and could run a gateway for it. An agent is recorded in three places: its Hermes profile, the stack's agent registry (`hermes/agents/registry.json`), and Boundary's own store. An agent list adds back any agent the registry names.

Hermes deletes a profile with `hermes profile delete`. The gateway socket has no method for it. The dashboard has an HTTP route, `DELETE /api/profiles/<name>`, which Boundary has no signed-in client for. Hermes's command can exit with an error after the profile's folder is gone, when only its routing cleanup is left.

## Decision

1. Deleting an agent deletes its conversations, memory, skills, scheduled jobs and saved sign-ins with its profile. There is no undo, and the sheet offers no export. What the agent wrote in channels stays.
2. The built-in agent and the orchestrator can't be deleted, nor the profiles the stack owns. Boundary sets these up itself.
3. Boundary runs `hermes profile delete <slug> --yes` through the gateway's `cli.exec`, over the connection it already has, so a remote stack works the same way. Boundary doesn't remove the folder itself: a gateway still running could write it back, and Hermes's own record of the deletion would be missing.
4. The profile's folder decides whether the delete worked, not the exit code or the text. A folder that is gone counts as deleted even when the command failed or its answer was lost. A folder that is still a profile, or can't be read, counts as a failure. When the answer was lost, Boundary keeps reading the folder for up to 30 s first, since Hermes may still be stopping the agent's gateway. When Hermes has marked the profile deleted but its folder is still there, Boundary runs the command once more, and a folder that remains after that counts as a failure.
5. The order is: stop the agent's replies, close its live sessions, delete the profile, remove the registry row, then remove Boundary's records. A failure at any step leaves the agent listed, and deleting it again finishes. While it runs, the agent takes no new messages and no agent is created.
6. A channel's turn doesn't record which member is speaking, so every running reply in a channel the agent belongs to is stopped.
7. Boundary keeps the deleted agent's slug, name and handle. Its old channel replies and answered mentions read "Ana (deleted)". A new agent doesn't get a deleted agent's slug, so a second Ana is `ana-2` and the old replies stay with the first. Importing chat history needs the exact slug, so it may take one back.

## Consequences

- `cli.exec` answers an exit code and text rather than typed fields. If Hermes adds a gateway method for deleting a profile, `deleteProfile` in `hermesGatewaySession.ts` is the one place to change.
- `deleteAgent.stack.test.ts` creates an agent, starts its gateway, deletes it, and checks that the folder and process are gone, stay gone, and that the name can be used again.
- Stopping an agent's gateway took about 9 s in that test, so the sheet stays open and busy until Hermes answers.
- Hermes stops a command that passes its time limit, 120 s here. On a very busy machine that has happened after it marked the profile deleted and before it removed the folder.
- Hermes installs its default plugins for a new profile in the background, and that can write a small folder back when the agent is deleted soon after it is created. The folder holds plugin markers only, and Hermes still counts the profile as deleted. [Change request 0068](../change-requests/0068-deleted-profile-written-back.md) asks for a fix.
- A login the agent saved to Bitwarden stays there.
