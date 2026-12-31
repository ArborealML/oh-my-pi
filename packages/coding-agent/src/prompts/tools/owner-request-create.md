{% if terminal %}Request one exact command that needs live human input or elevated privileges. The owner reviews the executable, arguments, and working directory in My Tasks and decides whether to start it in a private Arbalest terminal. The tool only records the request and returns its task ID.

- Pass an absolute executable path in `argv[0]` and each literal argument as a separate string. Do not wrap the command in `sudo` or in a shell. Set `elevated` only when that exact command needs elevated privileges.
- Explain why the owner is needed and what depends on the result. Never put secrets, credential placeholders, or private input in the arguments or brief. The owner enters any required input in the private terminal, not in chat or a task reply.
- Check `list_owner_requests` before creating a request. Reuse the existing task if this run was already requested. After the receipt, finish unrelated work, then use `wait` with `owner` set to its task ID.
- Only exit status zero confirms success. A completed task can report a nonzero exit status. A decline, cancellation, or unavailable result is not success. If the connection drops or a receipt times out, check the same task in My Tasks before proceeding. Do not create another task or rerun the command.
{% else %}
{% if decision %}Request a consequential choice that only the owner can make. Give distinct options, a concrete consequence for each, and your recommendation with reasons.
{% elif review %}Request the owner's judgment on an exact revision. Define what to inspect and what each verdict means. A review is not a mandatory approval.
{% elif input %}Request specific missing information that only the owner can provide. State which sources you searched first.
{% else %}Assign work that only the owner can do. State what the owner must deliver and how to tell when it is done.
{% endif %}
The request goes to My Tasks in Arbalest. A receipt confirms the request exists, not that the owner agreed or finished it.

- Inspect the available evidence first. Ask only when a material consequence requires the owner's authority, judgment, access, or physical action.
- Make routine, reversible choices yourself. Use an agent for technical advice or independent review unless the owner must provide the judgment.
- Use `list_owner_requests` first to check for an existing request and applicable owner guidance. Respect the stated scope. Update or comment on the existing request instead of duplicating it.
- Name the work in plain language. State what you found, what the owner must return, and precisely what cannot proceed.
- Never request credentials, secrets, or mandatory tool approvals here. Never act as the owner, infer consent from silence, or treat a task outcome as tool authorization.
- Continue independent work after the receipt. If work still depends on the reply and nothing independent remains, use `wait` with `owner` set to the request ID when that option is available.
- If no receipt arrives, check the list before trying again. Do not fall back to `ask` for a request that can wait.
{% endif %}
