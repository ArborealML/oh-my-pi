Propose a fresh session in the current workspace. Supply a self-contained starting prompt with the task, relevant context, and limits. Do not include secrets or start the prompt with a command.

You can also suggest where and how to start the session:

- `path`: A slash-separated subfolder of the current folder, such as `packages/app`. Leave it blank to use the current folder.
- `model`: An available model's exact `provider/id`. If you omit both `model` and `effort`, the new session uses its default model.
- `effort`: An effort level the model supports. If you supply only `effort`, the proposal uses the current chat's model.

The user can edit the prompt, folder, model, and effort in Companion. They can decline the proposal, request a revision, or approve it and start the session. Only the user can approve and start the session. Do not start it yourself, even if the user requests it in chat.

If the user requests a revision, apply their notes and call `propose_session` again for approval. If the launch outcome is unknown, do not retry. Ask the user to check Companion for the new session.
