{% if list %}List this session's My Tasks requests and applicable owner guidance. Pass `task` to include guidance for that parent task. Pass `id` instead to read a request's full reply history and open its evidence through `local://` links.

Use the list to avoid duplicate requests, not to poll for a reply. Read the detail before acting on a status or changing a request. Apply owner guidance only to its stated scope.
For a private terminal task, only the terminal outcome is reported. Do not ask for its input, output, or evidence.
{% else %}Change an open request from this session. Use its latest `version` from `list_owner_requests` and give a reason. If the version changed, read the current request and reconsider the change.

Use `comment` to add context or answer a clarification as the requester. Use `update` to change the brief when the work changes. Use `withdraw` when the work is no longer needed. Do not use these actions to impersonate the owner or alter a settled reply.
Private terminal tasks cannot be amended. Withdraw only if the command is no longer needed and the owner has not started it.
{% endif %}
