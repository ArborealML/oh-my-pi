import * as path from "node:path";
import type { SessionManager } from "../../session/session-manager";
import { replaceTabs, truncateToWidth } from "../../utils/text-width";
import { shortenPath, TRUNCATE_LENGTHS } from "../../utils/render-utils";
import type { LoadExtensionsResult } from "./types";

type Launch = { sessionManager: Pick<SessionManager, "getSessionId" | "getCwd"> };
const startupFailures = new WeakMap<Launch, { id: string; cwd: string; names: string[] }>();

/** Capture the launch identity before deferred binding. Never retain exceptions or full paths here. */
export function trackStartupFailures(session: Launch, eager: LoadExtensionsResult["errors"]) {
	const { sessionManager } = session;
	const id = sessionManager.getSessionId();
	const cwd = sessionManager.getCwd();
	const names: string[] = [];
	function record(errors: LoadExtensionsResult["errors"]) {
		for (const failure of errors) {
			if (names.length === 32) break;
			const file = path.basename(failure.path);
			const name = /^index\.[jt]s$/.test(file) ? path.basename(path.dirname(failure.path)) : file;
			names.push(/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,79}$/.test(name) ? name : "Unnamed extension");
		}
		if (names.length) startupFailures.set(session, { id, cwd, names });
	}
	record(eager);
	return record;
}

export function startupFailureNames(session: Launch): readonly string[] | undefined {
	const failures = startupFailures.get(session);
	if (
		failures &&
		failures.id === session.sessionManager.getSessionId() &&
		failures.cwd === session.sessionManager.getCwd()
	)
		return failures.names;
	return undefined;
}

/** Formats extension load failures for user-visible startup diagnostics. */
export function formatExtensionLoadNotifications(errors: LoadExtensionsResult["errors"]): string[] {
	const messages: string[] = [];
	for (const { path, error } of errors) {
		const displayPath = truncateToWidth(replaceTabs(shortenPath(path)), TRUNCATE_LENGTHS.CONTENT);
		const displayError = truncateToWidth(replaceTabs(error.replace(/\s+/g, " ").trim()), TRUNCATE_LENGTHS.LONG);
		messages.push(`Failed to load extension ${displayPath}: ${displayError}`);
	}
	return messages;
}
