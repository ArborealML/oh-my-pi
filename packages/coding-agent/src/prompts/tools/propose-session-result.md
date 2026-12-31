{% if status == "started" %}
Companion started session `{{session}}` with the prompt and settings that the user approved.
{% elif status == "revise" %}
The user requested changes. No session started. Apply these notes and call `propose_session` again with the revised proposal for approval.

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
No session started. {{reason}}
{% else %}
Companion cannot show the proposal. No session started.{% if reason %} {{reason}}{% endif %}
{% endif %}
