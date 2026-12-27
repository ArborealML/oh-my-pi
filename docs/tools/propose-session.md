# propose_session

> Ask the user to review and start a new session in the current workspace. Only the user can start it, through Companion.

## Availability

The tool is part of the default tool set for the main interactive session. It is not available to subagents or in noninteractive sessions. Review the proposal in the original Companion chat or in **Inbox → Review request**. A terminal reply cannot approve it.

## Inputs

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `prompt` | `string` | Yes | The first message in the new session. Use plain text with the task, relevant context, and limits. |

The prompt must contain non-whitespace text and fit within 65,536 bytes. Do not include secrets or begin with a command. The tool does not accept a different workspace or an existing session to resume.

## Review and results

Companion shows the workspace and an editable copy of the starting prompt. Choose one of these actions:

- **Decline:** Close the proposal without starting a session.
- **Request revision:** Send notes to the agent without starting a session. The agent must submit a new proposal with the revised prompt.
- **Approve and start:** Start a fresh session with the prompt as shown, including your edits. The tool waits for the launch result. On success, it returns the new session ID.

The tool does not approve a proposal after a timeout. If Companion reports a launch failure, no session started. If the tool cannot tell whether the launch succeeded, look for the new session in Companion before trying again.

## Source

- Entry: `packages/coding-agent/src/tools/propose-session.ts`
- Model-facing prompt: `packages/coding-agent/src/prompts/tools/propose-session.md`
- Review lifecycle: `packages/coding-agent/src/modes/companion-proposals.ts`
