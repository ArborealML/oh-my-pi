import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@oh-my-pi/pi-utils/dirs";

interface Owner {
	id: string;
	project: string;
	sessionFile?: string;
}

interface Input {
	op: string;
	text: string;
	target?: string;
	remove?: readonly number[];
	images?: readonly { mimeType: string; data: string }[];
	files?: readonly { name: string; data: string }[];
}

type Status = "notAdmitted" | "admitted" | "settled" | "failed" | "unknown";
interface Row {
	command: string;
	binding: string;
	fingerprint: string;
	outcome: "settled" | "failed" | null;
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const unavailable = "OMP could not record this command. Check the host's storage before sending again.";

function binding(owner: Owner): string {
	return new Bun.CryptoHasher("sha256")
		.update(JSON.stringify([owner.id, owner.project, owner.sessionFile]))
		.digest("hex");
}

// Keep neither prompts nor uploads in a second history. Frame each field so that
// changing a boundary, filename, attachment order, target or mode changes the key.
function fingerprint(input: Input): string {
	const hash = new Bun.CryptoHasher("sha256");
	const field = (value: string) => hash.update(`${Buffer.byteLength(value)}:`).update(value);
	field(input.op);
	field(input.target ?? "");
	field(input.text);
	if (input.remove) {
		field("remove");
		for (const index of input.remove) field(String(index));
	}
	for (const image of input.images ?? []) {
		field("image");
		field(image.mimeType);
		field(image.data);
	}
	for (const file of input.files ?? []) {
		field("file");
		field(file.name);
		field(file.data);
	}
	return hash.digest("hex");
}

export interface Admission {
	admit(): void;
	settle(failed: boolean): Status;
}

/** The profile owns one journal, independent of session compaction and socket lifetimes. */
export class CompanionReceipts {
	readonly #active = new Set<string>();
	readonly #db?: Database;
	readonly scope: string;

	constructor(root = join(getAgentDir(), "companion")) {
		let db: Database | undefined;
		try {
			mkdirSync(root, { recursive: true, mode: 0o700 });
			db = new Database(join(root, "receipts.sqlite"));
			db.exec(`PRAGMA busy_timeout = 250;
				PRAGMA synchronous = FULL;
				CREATE TABLE IF NOT EXISTS journal (singleton INTEGER PRIMARY KEY CHECK(singleton = 1), scope TEXT NOT NULL);
				CREATE TABLE IF NOT EXISTS commands (
					command TEXT PRIMARY KEY, binding TEXT NOT NULL, fingerprint TEXT NOT NULL,
					outcome TEXT CHECK(outcome IN ('settled','failed'))
				)`);
			db.run("INSERT OR IGNORE INTO journal VALUES (1, ?)", [crypto.randomUUID()]);
			const row = db.query<{ scope: string }, []>("SELECT scope FROM journal WHERE singleton = 1").get();
			if (!row || !uuid.test(row.scope)) throw new Error(unavailable);
			this.scope = row.scope;
			this.#db = db;
		} catch {
			db?.close();
			// Never downgrade a broken journal to an untracked send. Terminal
			// input, decisions and read-only Companion actions remain available.
			this.scope = "unavailable";
		}
	}

	close(): void {
		this.#db?.close();
	}

	#read(command: string): Row | null {
		if (!this.#db || !command.startsWith(`${this.scope}:`) || !uuid.test(command.slice(this.scope.length + 1)))
			throw new Error(unavailable);
		return this.#db.query<Row, [string]>("SELECT * FROM commands WHERE command = ?").get(command);
	}

	#status(row: Row): Status {
		// A dead owner's unacknowledged dispatch may already have had effects.
		return row.outcome ?? (this.#active.has(row.command) ? "admitted" : "unknown");
	}

	lookup(command: string, owner: Owner): Status {
		try {
			const row = this.#read(command);
			if (!row) return "notAdmitted";
			return row.binding === binding(owner) ? this.#status(row) : "unknown";
		} catch {
			return "unknown";
		}
	}

	prepare(command: string, owner: Owner, input: Input): Admission | Status {
		let row: Row | null;
		try {
			row = this.#read(command);
		} catch {
			throw new Error(unavailable);
		}
		const session = binding(owner);
		const digest = fingerprint(input);
		if (row) {
			if (row.binding !== session || row.fingerprint !== digest)
				throw new Error("This command ID already belongs to a different submission.");
			return this.#status(row);
		}
		let admitted = false;
		return {
			admit: () => {
				// The primary key arbitrates simultaneous claims. Commit before invoking
				// the host; do not hold a write transaction across an interactive turn.
				try {
					this.#db!.run("INSERT INTO commands VALUES (?, ?, ?, NULL)", [command, session, digest]);
					this.#active.add(command);
					admitted = true;
				} catch {
					throw new Error(unavailable);
				}
			},
			settle: failed => {
				if (!admitted) return "notAdmitted";
				this.#active.delete(command);
				const outcome = failed ? "failed" : "settled";
				try {
					const result = this.#db!.run("UPDATE commands SET outcome = ? WHERE command = ? AND outcome IS NULL", [
						outcome,
						command,
					]);
					if (result.changes === 1) return outcome;
				} catch {
					// A failed settlement cannot undo dispatch or authorize a retry.
				}
				return "unknown";
			},
		};
	}
}
