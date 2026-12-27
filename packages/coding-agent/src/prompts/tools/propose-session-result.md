{% if status == "started" %}
Companion started session `{{session}}` in this workspace with the prompt that the user approved.
{% elif status == "revise" %}
The user requested changes. No session started. Apply these notes and call `propose_session` again with the revised prompt for approval.

{{feedback}}
{% elif status == "rejected" %}
The user declined the proposal. No session started. Do not resubmit it unless the user asks.
{% elif status == "canceled" %}
The proposal was canceled before approval. No session started.
{% elif status == "failed" %}
Companion reported that the session did not start: {{reason}}
{% elif status == "uncertain" %}
The user approved the proposal, but Companion could not confirm whether the session started. Do not retry. Ask the user to check Companion.
{% elif status == "busy" %}
A proposal is already open in this session. Wait for it to finish.
{% elif status == "invalid" %}
Enter a starting prompt with at least one non-whitespace character and at most 65,536 bytes.
{% else %}
Companion cannot show the proposal. No session started.{% if reason %} {{reason}}{% endif %}
{% endif %}
