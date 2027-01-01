# Step plans: living spec

|           |                                                                                                                                                                                                                                                                                                     |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Status    | Accepted; phases 2 and 3 built behind a feature flag                                                                                                                                                                                                                                                |
| Visuals   | [prototype.html](prototype.html) (click-through, rationale below the window)                                                                                                                                                                                                                        |
| Decisions | [ADR 0086](../adr/0086-step-plans.md)                                                                                                                                                                                                                                                               |
| Stack     | [CR 0058](../change-requests/0058-step-plans.md) (R1 answered 22 Dec 2026; R2 and R3 not planned)                                                                                                                                                                                                   |
| Started   | 11 Dec 2026                                                                                                                                                                                                                                                                                         |
| Builds on | [task activity spec](../kanban-activity-ux-study/spec.md), [ADR 0006](../adr/0006-tool-approval-interrupt.md), [ADR 0027](../adr/0027-host-bridge.md), [ADR 0030](../adr/0030-board-is-a-view-of-tasks.md), [ADR 0083](../adr/0083-a-stack-of-models.md), [ADR 0081](../adr/0081-boundary-zones.md) |

## Progress

| Phase                                                  | Status                        | Depends on       |
| ------------------------------------------------------ | ----------------------------- | ---------------- |
| 1 Prototype                                            | Done                          | —                |
| 2 Plan card and rules in the chat                      | Built, not yet tried in app   | 1                |
| 3 Runner: one step at a time, holds, pause and resume  | Built, not yet tried in app   | 2                |
| 4 Run page, pointer card, Tasks listing, notifications | Not started                   | 3                |
| 5 Success criteria and retries                         | Not started; needs a decision | 3                |
| 6 Plan revisions during a run                          | Not started                   | 3                |
| 7 A model per step                                     | Not started                   | 3                |
| 8 Branch groups (if/else)                              | Not started; needs a decision | 3                |
| 9 Runs the stack drives                                | Waiting on the stack          | 4, CR 0058 R2–R3 |

Phases 3 and 4 together are the first version a user can rely on: a plan that runs, holds where it was told to and can be found again. Phase 2 can ship alone behind a feature flag.

## Goal

A user asks the agent to plan a job, gets the plan back as a list of steps, sets where the run should stop and ask, what counts as done and which steps can run on another model, and then leaves it. The app holds the run to those rules, whatever model runs the steps, and tells the user when it needs them. The chat stays free while the run works.

## Non-goals

- **A workflow editor.** The agent writes the plan; the user sets rules and asks for changes in words. There is no canvas, and no adding or reordering steps by dragging.
- **Saved plans that run again or on a schedule.** Open question 2.
- **Arbitrary graphs.** Branches are groups inside the list (ADR 0086 decision 4). Work whose paths split and merge freely belongs on the kanban board.
- **Replacing the kanban board.** Kanban tasks stay separate pieces of work that Hermes dispatches. A run is one ordered job with control points.

## Decisions

1. **The app enforces the rules** (ADR 0086 decision 1). The runner sends one step per turn and reads the rules before and after it. Nothing about a rule is put in the agent's prompt except a step's note.
2. **Three agent tools on the `boundary` MCP server.** `propose_plan`, `finish_step` and `revise_plan` sit beside the host tools in `src/main/services/hostBridge/hostTools.ts`. Their arguments:
   - `propose_plan`: `title`, and `steps`, each with `title` and `detail` (what the agent intends to do, shown under the title).
   - `finish_step`: `run_id`, `step_id`, `summary`, `outcome` (`done`, `blocked` or `failed`) and an optional `question` for the user when blocked.
   - `revise_plan`: `run_id`, `reason`, and `changes`, each one `add` (after a step id), `change` (a step id with a new title or detail) or `remove` (a step id).
3. **The plan card comes from the tool call,** the way kanban task cards come from `kanban_create` rows (`TaskCards.tsx`). Reloading the chat rebuilds it from the transcript, and the rules the user set come from Boundary's store, keyed by the chat and the call id, since Hermes keeps call ids unique only within a chat.
4. **Rules on the row.** **On start** and **On finish** show on hover as dashed buttons and stay as solid chips once set. The ⋯ menu holds **Model**, **Add a note** and **Skip step**. A skipped step is greyed and keeps its number. The choices and what each does are the table in the prototype's rationale.
5. **Stored shape** is ADR 0086 decision 4: a sequence of nodes with step ids that never change, each step's rules as a list of `{ point, kind, settings }`, and a format number on the stored plan and run. A rule the runner doesn't know holds the run with "This step has a rule this version of Boundary can't apply."
6. **A run is one Hermes session on the chat's agent.** Its first message holds the plan, a summary of the chat (written by one model call when **Run plan** is pressed, shown on the run page and editable before it starts) and the first step. Each later turn holds one step: its title, detail, note, and the run and step ids for the tools.
7. **Holds** are an `ApprovalInterrupt`-style block inside the step on the run page, and the bar over the run page's message box repeats the state. Each hold raises one notification (title of the plan and "needs you", never the step's content), adds to the Tasks row count and to the Dock badge (`appBadge.ts`).
8. **Where the run is driven is stated** on the run page: "Runs while Boundary is open. Quitting or sleeping this Mac pauses it." When the run waits behind a chat for a local model (`workloadScheduler.ts`), its state reads **Waiting for the model**.
9. **Tasks lists runs with kanban tasks.** A run is one row: the plan's title, "Step 3 of 6" and its state. Held runs go in **Needs you**, working and waiting runs in **Running**, finished and stopped runs in **Done**. A run has no board column; the **Board** view shows kanban tasks only.
10. **The result goes back to the chat.** When the run ends, the pointer card becomes a result card with the run's final summary and a link to the run page. The card is Boundary's, not a message in the chat's Hermes session, which has no way to take an appended message (CR 0011 R2). The chat's next turn carries the summary as turn context that isn't stored as the user's message (CR 0010 R1), so the agent knows the result without a model call when the run ends.

Until phase 4 adds the run page, decisions that name it apply to the plan card in the chat: the summary of the chat is read and edited there before the run starts (decision 6), the line about where the run is driven and **Waiting for the model** show there (decision 8), and a hold is a block inside its step on the card (decision 7). The run's session is an ordinary chat in the list, titled with the plan's title, and **Open chat** on the card goes to it. Approvals are answered there.

## Phase 2 · Plan card and rules in the chat

1. Register `propose_plan` on the `boundary` server. Its result tells the agent the plan is shown to the user and to wait for them.
2. Render the plan card in the chat from the call: title, numbered steps with detail, **On start** and **On finish** buttons, the ⋯ menu, and **Run plan**. Until phase 3 ships, **Run plan** is hidden.
3. Store the plan in Boundary's data, keyed by the chat and the tool call id, with the format number and the rules as the user sets them. Deleting the chat deletes its plans.
4. A second `propose_plan` in the same chat shows a new card, and the earlier card reads "Replaced by a newer plan" with its rules kept for reference.
5. A feature flag, `BOUNDARY_STEP_PLANS` (**Step plans**), gates the tool and the card.
6. A turn that ends on `propose_plan` with no reply text shows the card under the user's message once the chat is reloaded. A branched chat has no cards from before the branch, because Hermes copies only the messages.
7. The **Model** choice is saved now and takes effect in phase 7.

**Acceptance**

- [x] 2.1 Asking the agent to plan a job with the flag on shows a plan card, with no plan text parsed from the reply.
- [x] 2.2 Rules set on the card survive a reload of the chat and a restart of the app.
- [x] 2.3 With the flag off, `propose_plan` isn't listed to the agent and no card renders.
- [x] 2.4 A stored plan written with a format number newer than the app's shows the card read-only with "Made by a newer version of Boundary."

## Phase 3 · Runner: one step at a time, holds, pause and resume

1. **Run plan** creates the run, its session and the chat summary, and starts step 1 unless its rule says **Check with me**.
2. The runner sends one step per turn. A step ends on `finish_step` or when the turn ends without one; in the second case the last reply is the summary and the step reads "Finished without a report." A turn that errors or is stopped with no report isn't a finished step: the run holds as for a failed one.
3. `finish_step` with `blocked` holds the run with the agent's question and a reply box. `failed` holds with **Try again**, **Skip this step** and **Stop plan**.
4. **Check with me** holds before the step with its title and detail, and offers **Go ahead**, **Skip this step** and **Stop plan**, each with an optional note sent with the step. **Tell me** sends a notification and goes on. **Show me the result** holds after the step with its summary and **Continue**. Until phase 5 checks them, a step with **Success criteria** also holds after it finishes, showing the criteria, with **Continue**, **Try again** and **Stop plan**.
5. Run and step ids: the bridge refuses `finish_step` and `revise_plan` whose ids name no step in flight, with a message telling the agent which ids to use. This is the fallback ADR 0086 names until CR 0054 R2 carries the session on MCP calls.
6. Pause and resume: no step starts while Boundary isn't running. On launch, the runner reads each running run's session (the rows in the `session.resume` reply) to see whether the step in flight called `finish_step` or ended, and carries on from there. Before sending a step again it checks `auto_continue` in the `session.resume` reply: after a Hermes restart, Hermes v1.0.0 re-sends an interrupted turn itself (within 15 minutes, up to twice, by default), and the runner then waits for that turn instead. Quitting Boundary also stops a stack on this Mac. Hermes then interrupts the turn and doesn't continue it, so on the next launch Boundary sends the step once more, telling the agent to check what was already done. A step cut off a second time holds with **Try again**, **Skip this step** and **Stop plan**.
7. **Stop plan** asks first, interrupts a step in flight and marks the run stopped.

**Acceptance**

- [x] 3.1 A three-step plan with **Check with me** on step 2 runs step 1, holds before step 2, and runs step 2 only after **Go ahead**.
- [x] 3.2 A note given with **Go ahead** appears in step 2's prompt and in no other step's.
- [x] 3.3 A step whose model never calls `finish_step` still finishes when its turn ends, and the run moves on.
- [x] 3.4 Quitting the app during step 2 and opening it after the turn ended starts step 3 without asking the agent again for step 2.
- [x] 3.5 A `finish_step` call with another run's id is refused and changes neither run.
- [x] 3.6 When Hermes restarts during a step and re-sends the interrupted turn itself, the runner doesn't send the step a second time.
- [x] 3.7 A unit test drives the runner with a fake gateway that ends turns with and without `finish_step`, and with fake timers for every wait.

## Phase 4 · Run page, pointer card, Tasks listing, notifications

1. The run page under Tasks: header with the plan title, the chat it came from and the line from decision 8; the plan card with each step's state, summary and holds; a message box whose messages go to the run's session as notes for the next step.
2. The chat's pointer card shows the run's state and current step and opens the run page.
3. Tasks lists runs per decision 9, and the Tasks row count includes held runs.
4. Holds raise notifications and the Dock badge per decision 7. Clicking the notification opens the run page on the held step.
5. When the run ends, the pointer card becomes the result card from decision 10.

**Acceptance**

- [ ] 4.1 A held run shows in **Needs you**, adds one to the Tasks row count and the Dock badge, and both drop when the hold is answered.
- [ ] 4.2 A hold while the window is in the background raises one notification whose body names the plan and not the step's content.
- [ ] 4.3 The pointer card in the chat shows the same step and state as the run page while the run moves.
- [ ] 4.4 Sending a chat message during a run starts a normal chat turn and doesn't change the run.
- [ ] 4.5 A finished run turns its pointer card into a result card, and the chat's next turn can answer a question about the result.

## Phase 5 · Success criteria and retries

Needs open question 1 answered first.

1. **Success criteria** on a step takes text and a retry count (default 2, at most 5).
2. After `finish_step`, a model call outside the run's session gets the criteria, the summary and the step's tool results (names, arguments and results from the session's tool rows, capped in length), and answers pass or fail with one sentence of reason.
3. A fail sends the agent the reason and the same step again. After the last retry the run holds with the reason and **Try again**, **Count it as done** and **Stop plan**.
4. The step shows each check's result and reason.

**Acceptance**

- [ ] 5.1 A step whose criteria fail twice with a retry count of 2 runs three times in total, then holds.
- [ ] 5.2 **Count it as done** marks the step done with "Counted as done by you" and moves on.
- [ ] 5.3 The checker's call goes through a route that ADR 0081's zones allow for the chat the run came from.

## Phase 6 · Plan revisions during a run

1. `revise_plan` changes that touch no step with a rule and no step that has run apply at once and are listed in the step where they were made.
2. Changes that touch a step with a rule, or one that has run, hold the run with the change shown in the list and **Accept change** and **Keep the plan**.
3. A removed step stays in the list, struck through, with its number.

**Acceptance**

- [ ] 6.1 Removing a step that has **Check with me** holds the run; **Keep the plan** leaves the step and tells the agent the change was refused.
- [ ] 6.2 Adding a step after step 2 shows it as 2a and keeps the later numbers.

## Phase 7 · A model per step

1. The ⋯ menu's **Model** lists the models in the chat's stack (ADR 0083 rows) and **Use the chat's stack**.
2. The runner sets the run session's own stack to that model for the step's turn and puts it back after.
3. The step shows which model ran it.

**Acceptance**

- [ ] 7.1 A step set to a local model runs on that model and the next step returns to the chat's stack, as the router's served-model record shows.

## Phase 8 · Branch groups (if/else)

Needs a decision on how branches are proposed by the agent and shown before this phase is planned. The stored shape already allows it (decision 5). The condition is the previous step's outcome, its success check, or a checker model's answer to a question the user writes. The agent doesn't choose the branch.

## Phase 9 · Runs the stack drives

When CR 0058 lands, the runner hands the run to the stack and reads its state from there. The run page's line in decision 8 becomes "Runs on your agent stack, even when Boundary is closed." The rest of the UI doesn't change. The stack's answer to CR 0058 R1 puts the run driver in its client gateway, so Boundary has to connect to that gateway for runs first.

## Open questions

1. **Which model checks success criteria,** and whether the user sees its reasoning beyond one sentence. Options: the first row of the chat's stack, or a stack set for checks in Settings with a stated lowest zone.
2. **Saving a plan to run again,** with inputs and perhaps a schedule.
3. **Standing rules** across plans ("always check with me before anything that sends mail"): here, or in boundary zones.
4. **How the agent proposes a branch** in `propose_plan`, and how a small model is kept from proposing them where a list would do.
5. **Context in long runs.** A run is one session, so step 9 carries steps 1–8. Whether the runner should compress earlier steps to their summaries, and when.
