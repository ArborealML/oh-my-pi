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
