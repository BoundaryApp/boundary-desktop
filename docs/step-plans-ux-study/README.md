# Step plans UX study

A click-through for asking the agent to plan a job and getting the plan back as a card of steps, each with rules for what happens when it starts and finishes. **On start** can be set to **Check with me** or **Tell me**; **On finish** to **Show me the result** or **Success criteria**, which a separate check runs before the step counts as done. Pressing **Run plan** gives the run its own page under **Tasks**, and the chat keeps a pointer card that follows it, so the chat stays free while the run works. The app holds the run wherever a rule says to and tells you through a notification and a count on the Tasks row.

| File                             | Role                                                  |
| -------------------------------- | ----------------------------------------------------- |
| [prototype.html](prototype.html) | Click-through of ten states, with the rationale below |
| [spec.md](spec.md)               | Living spec: phases, acceptance criteria, progress    |

Open `prototype.html` in a browser. The numbered steps walk from the proposed plan through setting rules, the run leaving the chat, the Tasks list, a hold before step 1, the chat carrying on while the run works, a plan change that removes a step with a rule, a failed success check and the finished run. The arrow keys move between them. The rule menus work in every state; the Tasks row, the chat in the rail, **Open** and the back link switch views; and **Run plan**, **Go ahead**, **Remove step and rule** and **Count it as done** move the tour on.

The newsletter, calendars, tasks, member counts and times are made up. The agent tools the mock assumes (`propose_plan`, `start_step`, `finish_step`, `revise_plan`) don't exist in the agent stack yet.

The decisions are recorded in [ADR 0086](../adr/0086-step-plans.md).
