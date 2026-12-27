# 0058 · Step plans: runs the stack drives, with holds a client answers

**Serves:** [step plans spec](../step-plans-ux-study/spec.md), phase 9; [ADR 0086](../adr/0086-step-plans.md) decisions 4 and 11.
**Status:** R1 answered 2026-12-22: runs go beside kanban, in a run driver in the client gateway · R2 and R3 not planned or built; R2 waits on the client gateway moving to the native Hermes protocol

## Background

Checked against Hermes v0.23.2 (`nousresearch/hermes-agent:v0.23.2`, the image stack v0.3.21 pins) and v0.23.6, read-only with `docker run --rm --network none` and `grep` under `/opt/hermes`. The kanban tools and promotion code are the same in both.

Boundary is adding step plans: the agent proposes a plan as a list of steps, the user sets a rule at each step's start and finish (go, check with me, tell me; move on, show me the result, success criteria with retries), and a runner feeds the agent one step at a time and holds where a rule says to. The point is that the rules are kept by code, not by the model, so a small local model keeps to them as well as a large one.

Boundary will build the runner itself first. It serves the agent's tools (`propose_plan`, `finish_step`, `revise_plan`) from its `boundary` MCP server and sends each step as a turn in one session. That needs nothing from the stack beyond [CR 0054](0054-per-chat-mcp-tools.md) R2 (the session on each MCP tool call), which would replace a run id the tools take as an argument. Its limit is that a run stops starting steps while Boundary is closed or the Mac sleeps. This request is for the stack to drive runs so they carry on without the app, with the UI unchanged.

What Hermes has today, and why neither part covers it:

- **`todo_list`** (`tools/todo_tool.py`) keeps an ordered checklist in the session with `parent` for nesting, and the gateway sends `todo.updated` with the full snapshot (`tui_gateway/contracts/events.py`). The model writes the list and marks items done; nothing outside the model starts, holds or checks an item.
- **Kanban** orders tasks with `parents` on `kanban_create` and `kanban_link`: a child stays in `todo` until every parent is `done`, then `recompute_ready` (`hermes_cli/kanban_db.py`) promotes it to `ready`, and the dispatcher calls it on every pass (`kanban_db_dispatch.py`). There is no per-task hold before a task starts. `kanban.auto_promote_children: false` skips promotion only at decomposition (`kanban_decompose.py`), and the dispatcher's next pass promotes the children anyway. `kanban_block` and `kanban_request_review` stop a task only when the worker calls them, so they can't carry a rule the user set.
- Each kanban task runs as its own worker process with its own context (see the [task activity spec](../kanban-activity-ux-study/spec.md)'s backend notes). The steps of a plan share one session, so step 4 sees what steps 1–3 did.

## R1 · Say whether runs belong in the kanban dispatcher or beside it

**Why:** the rest of this request can be met by extending kanban (a task whose steps continue one worker session, a hold column, a rule per task) or by a separate run driver that reuses the dispatcher's process handling. Boundary's UI is the same either way, but the gateway surface in R3 depends on the answer, and the stack's developer knows the kernel's plans (`kanban_workflow.py` describes per-board columns as upcoming).

**Ask:** a reply naming the approach, and whether the step tools in R2 could be the same tools a kanban worker calls.

**Acceptance:** a reply under this item.

**Boundary fallback:** Boundary drives runs (spec phases 3–4).

**Priority:** Wanted.

> **Stack reply (2026-12-22, checked against Hermes v1.0.0):** Beside it. If the stack drives runs, a separate run driver does it, in the stack's client
> gateway. It stores the plan, rules and run state, and sends each step as a turn in one ordinary
> Hermes session. Kanban stays the place for separate pieces of work.
>
> **Why not kanban**
>
> - **Sessions.** Hermes derives a kanban session's id from the board, task and attempt, so each
>   task and each retry gets a new session. Hermes also refuses to resume a kanban session as an
>   ordinary chat.
> - **Questions.** Kanban turns are marked as having nobody to answer. By default a dangerous
>   command is refused and a clarifying question gets a canned reply.
> - **Size.** One session across tasks, plus rules per step, means patching several Hermes files.
>   That is past what we carry as an overlay.
>
> **Two corrections to the background**
>
> - Kanban can hold a task before it starts, in v0.23.2 and v0.23.6 too. A child created with
>   `initial_status: "blocked"`, or parked with no wake time, stays put after its parents finish
>   until it is unblocked. So the missing hold isn't the reason; the session is.
> - The process the dispatcher starts doesn't run the agent. It submits the task to the profile's
>   gateway and waits, so a driver has no process handling to reuse from it.
>
> **Surviving a restart**
>
> Hermes' native protocol (`hermes-gateway-v1`) takes a submission id with each turn and keeps a
> receipt. Sending the same id again returns the first receipt instead of running the turn twice. A
> turn cut off by a restart is marked `unknown` and never re-sent, so the driver would hold the run
> there. The dashboard's `/api/ws`, which Boundary and our client gateway use today, has no such id.
> Moving the client gateway to the native protocol is therefore a prerequisite for R2. We have not
> tested reaching it from the client gateway's container.
>
> **Step tools**
>
> They can't be the kanban worker's tools. `kanban_complete` and `kanban_block` act on the worker's
> assigned card and end that attempt, while `finish_step` has to leave the session open for the next
> step. They can keep the names and arguments of your `boundary` tools, without `run_id` and the
> current step's `step_id`. The native protocol accepts MCP servers per session, so the driver can
> give each run's session its own server address. That identifies the run and limits the tools to
> that session, without waiting for CR 0054 R2.
>
> **What this means for R3**
>
> Run methods and events would be `_io.github.kaxline.stack/` extensions on the client gateway's ACP
> connection, so Boundary would need to connect to it, at least for runs.
>
> **For your own runner**
>
> After Hermes itself restarts, `session.resume` on `/api/ws` can re-send the interrupted turn by
> itself: by default within 15 minutes, up to twice. The resume reply then carries `auto_continue`.
> Check for it before sending the step again, or the step can run twice.
>
> **Question for R2**
>
> When a step needs a tool approval and no client is connected, should the run hold until someone
> answers? Today our client gateway denies it.
>
> **Boundary reply (2026-12-22):** agreed on all of R1. On the points raised:
>
> - **Question for R2: hold.** When a step needs a tool approval and no client is connected, the run should hold with that approval pending until someone answers it, and carry on from there. A denial would let the agent work around the refusal or end the step as failed, with nobody having decided. The hold should reach clients like any other hold in R3, naming the step and the approval. Other sessions on the client gateway can keep denying.
> - **Kanban's hold.** Correction accepted: `initial_status: "blocked"` does hold a task before it starts, so the Background's "no per-task hold" is wrong. The session is the reason to go beside kanban.
> - **Interrupted turns.** Confirmed in Hermes v1.0.0 (`tui_gateway/session_auto_continue.py`, `desktop.auto_continue`: on by default, 15 minutes, 2 attempts). Boundary's runner will check `auto_continue` on `session.resume` before it sends a step again; the spec's phase 3 says so.
> - **Client gateway for R3.** Understood. Boundary doesn't connect to it today, so phase 9 of the spec now depends on that as well. R2 and R3 stay Later.

## R2 · A run the stack drives

**Why:** a run should keep going while Boundary is closed and stop exactly where the user's rules say, on any model.

**Ask:** a stored run that holds:

- **The plan as a tree.** A sequence of nodes, each a step or a group holding sequences of its own. Steps have ids that never change. Only the plain sequence needs to run at first; the shape should take groups (if/else, repeat for each, run together) later without a migration. See ADR 0086 decision 4.
- **Rules as a list per step.** Each rule names its point (`before_start`, `after_finish`), its kind and its settings. The first kinds are `check_with_me` and `tell_me` before start, and `show_result` and `success_criteria` (text, retry count) after finish. A driver that meets a kind or point it doesn't know holds the run rather than skipping the rule.
- **A format number** on the stored run, raised when an older driver couldn't read a change safely.
- **One session per run**, with each step sent as a turn holding that step's title, detail and note, and per-step settings for the model route and skip.
- **A driver** that starts the next step when the previous one finished and no rule holds, holds the run where a rule or the agent's `blocked` outcome says, and survives a gateway restart without re-running a finished step.

**Acceptance:** a three-step run with `check_with_me` on step 2, started from a client that then disconnects, runs step 1, holds before step 2, and after the hold is answered over R3 runs steps 2 and 3 with no client connected. A test drives this through the gateway with a fake model.

**Boundary fallback:** Boundary's runner (spec phase 3). Once this and R3 land, Boundary's run store and runner go away and the run page reads the stack's run.

**Priority:** Later.

## R3 · Step tools and a gateway surface for runs

**Why:** when the stack drives, the agent's step tools have to be the stack's, and a client has to see the run and answer its holds.

**Ask:**

- The tools `propose_plan`, `finish_step` (summary, outcome `done` / `blocked` / `failed`, optional question) and `revise_plan` (changes by step id, with a reason), offered only in the sessions where they apply. The run and step come from the session, not from arguments.
- `revise_plan` applies a change that touches no step with a rule and no step that has run, and holds the run on any other change until a client accepts or refuses it.
- Gateway methods to create a run from a proposed plan with the client's rules, to read a run, and to answer a hold (`go`, `skip`, `stop`, `accept_change`, `keep_plan`, with an optional note for the agent). Events when a run's state or current step changes and when it holds.
- The success-criteria check, if R2's driver runs it: a model call outside the run's session with the criteria, the step's summary and its tool results, on a route the run names.

**Acceptance:** a client that connects to a held run reads its steps, rules and hold, answers it and receives the state events that follow. A `revise_plan` that removes a step with a rule produces a hold event, and `keep_plan` leaves the step in place and tells the agent the change was refused.

**Boundary fallback:** the tools on the `boundary` MCP server and Boundary's runner (spec phases 2–6).

**Priority:** Later.

## Not asked

- **Saved plans and schedules.** Boundary hasn't decided whether a plan can be run again (spec open question 2).
- **Standing rules across plans.** They may belong in Boundary's zones rather than on a step (spec open question 3).
