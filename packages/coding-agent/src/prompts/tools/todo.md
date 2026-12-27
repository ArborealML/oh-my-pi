Put `todo` calls in the same response as real tool calls. Put `init` before the first read or action. When you begin or resume work on a todo, call `start` with its exact text beside the first real action. Call `start` even if the todo is already `in_progress`. Automatic selection does not record a start. Do not repeat `start` while you continue the same work.
Params: `op` plus `list`, `items`, `task`, `phase` only (no `tasks` field). Examples:
- `{"op":"init","list":[{"phase":"Investigate","items":["Read config","Reproduce bug"]},{"phase":"Fix","items":["Patch parser"]}]}`
- `{"op":"init","items":["Read config","Patch parser"]}`
- `{"op":"start","task":"Read config"}`
- `{"op":"done","task":"Read config"}`
`task` is a task's verbatim text string (or array of them), NEVER a list index (1) or generated ID (task-1). Unique, stable task/phase names; lost text: view, NEVER guess.
`append` requires `items`; omitted `phase` uses the in-progress task's phase, else the first pending task's phase, else the last phase, else a new `Tasks` phase. Supply `phase` to target another phase.
Before work, init for 3+ steps, requested task sets, or new instructions. MUST list EVERY user item separately (phased/numbered/bulleted/N); NEVER omit or remember leftovers.
If no todo is active, the tool selects the earliest pending todo in phase order. If multiple todos are active, only the earliest stays active. Completing a todo out of order can move selection back, but does not reopen completed todos. `start` cannot reopen completed or dropped todos. Mark a todo done as soon as you finish it.
