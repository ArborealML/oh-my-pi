Propose a fresh session in the current workspace. Supply a self-contained starting prompt with the task, relevant context, and limits. Do not include secrets or start the prompt with a command.

Companion shows the prompt to the user. The user can edit it, decline it, request a revision, or approve it and start the session. Only the user can approve and start the session through Companion. Do not start it yourself, even if the user requests it in chat.

If the user requests a revision, apply their notes and call `propose_session` again with the revised prompt. If the launch outcome is unknown, do not retry. Ask the user to check Companion for the new session.
