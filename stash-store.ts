import { createHash } from "node:crypto";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

/**
 * A stashed prompt. `createdAt` is milliseconds since the Unix epoch.
 */
export type StashItem = {
	id: string;
	text: string;
	createdAt: number;
};

/**
 * The one seam extension code depends on. Both the production journal adapter
 * and a memory fake satisfy this interface. The `cwd` on every method is the
 * pi working directory; the store maps it to a project (git root) so every
 * subdirectory of a monorepo shares one stash pile.
 */
export interface StashStore {
	/** All stashes for the project, newest first. */
	load(cwd: string): StashItem[];
	/** Record a new stash and return it (id + createdAt generated here). */
	add(cwd: string, text: string): StashItem;
	/** Delete a stash permanently. */
	remove(cwd: string, id: string): void;
}

type AddOp = { op: "add"; item: StashItem };
type DelOp = { op: "del"; id: string };

const LOCK_STALE_MS = 5_000;
const LOCK_RETRY_MS = 10;
const LOCK_TIMEOUT_MS = 2_000;
const DEFAULT_COMPACT_THRESHOLD = 300;

const isValidItem = (it: unknown): it is StashItem => {
	const i = it as Partial<StashItem> | null;
	return !!i && typeof i.id === "string" && typeof i.text === "string" && typeof i.createdAt === "number";
};

const makeId = (): string => `${Date.now()}-${Math.random().toString(16).slice(2)}`;

/**
 * Walk up from `cwd` until a `.git` marker (file or directory) is found.
 * Falls back to `cwd` itself when there is no enclosing repository.
 */
export const resolveProjectRoot = (cwd: string): string => {
	let dir = resolve(cwd);
	for (;;) {
		if (existsSync(join(dir, ".git"))) return dir;
		const parent = dirname(dir);
		if (parent === dir) return resolve(cwd);
		dir = parent;
	}
};

/**
 * The journal file for a project. Keyed by git root; a short hash disambiguates
 * roots whose flattened paths collide (e.g. `a-b/c` vs `a/b-c`).
 */
export const journalFilePath = (baseDir: string, cwd: string): string => {
	const root = resolveProjectRoot(cwd);
	const slug = root.replace(/[\\/]+/g, "-").replace(/^-+|-+$/g, "");
	const hash = createHash("sha1").update(root).digest("hex").slice(0, 12);
	return join(baseDir, `${slug}--${hash}.jsonl`);
};

/**
 * Replay an append-only journal into its final state. Adds are upserts, deletes
 * are removals; a later line wins for a given id. Malformed lines are skipped
 * so a torn final line from a crash cannot corrupt earlier entries.
 */
export const replay = (lines: string[]): StashItem[] => {
	const map = new Map<string, StashItem>();
	for (const raw of lines) {
		const line = raw.trim();
		if (!line) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			continue;
		}
		if (!parsed || typeof parsed !== "object") continue;
		const op = parsed as Partial<AddOp> & Partial<DelOp>;
		if (op.op === "add" && isValidItem(op.item)) map.set(op.item.id, op.item);
		else if (op.op === "del" && typeof op.id === "string") map.delete(op.id);
	}
	return [...map.values()].sort((a, b) => b.createdAt - a.createdAt);
};

const sleepSync = (ms: number): void => {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

/**
 * Run `fn` while holding an exclusive lock on `file`. A stale lock (older than
 * LOCK_STALE_MS, e.g. left by a crashed process) is stolen. If the lock cannot
 * be acquired within the timeout the body still runs — degraded, but a lost
 * append is far rarer than a blocked session.
 */
const withFileLock = (file: string, fn: () => void): void => {
	const lockPath = `${file}.lock`;
	const deadline = Date.now() + LOCK_TIMEOUT_MS;
	let acquired = false;
	for (;;) {
		try {
			writeFileSync(lockPath, String(process.pid), { flag: "wx" });
			acquired = true;
			break;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "EEXIST") break;
			try {
				if (Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS) {
					try {
						unlinkSync(lockPath);
					} catch {}
					continue;
				}
			} catch {}
			if (Date.now() > deadline) break;
			sleepSync(LOCK_RETRY_MS);
		}
	}
	try {
		fn();
	} finally {
		if (acquired) {
			try {
				unlinkSync(lockPath);
			} catch {}
		}
	}
};

const appendLine = (file: string, line: string): void => {
	mkdirSync(dirname(file), { recursive: true });
	withFileLock(file, () => appendFileSync(file, `${line}\n`, "utf-8"));
};

const compactJournal = (file: string, threshold: number): void => {
	withFileLock(file, () => {
		const lines = readFileSync(file, "utf-8").split("\n").filter((l) => l.trim());
		if (lines.length <= threshold) return;
		const items = replay(lines);
		const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
		writeFileSync(
			tmp,
			items.map((it) => JSON.stringify({ op: "add", item: it } satisfies AddOp)).join("\n") +
				(items.length ? "\n" : ""),
			"utf-8",
		);
		renameSync(tmp, file);
	});
};

const readJournal = (file: string, threshold: number): StashItem[] => {
	try {
		if (!existsSync(file)) return [];
		const items = replay(readFileSync(file, "utf-8").split("\n"));
		compactJournal(file, threshold);
		return items;
	} catch (err) {
		console.error(`prompt-stash: failed to load ${file}:`, err);
		return [];
	}
};

/**
 * Production adapter: an append-only JSONL journal under `baseDir`. Replay is
 * the merge, so concurrent sessions cannot lose each other's stashes. Writes
 * hold an exclusive lock; the journal compacts once it exceeds the threshold.
 */
export const createJournalStashStore = (
	baseDir: string,
	options?: { compactThreshold?: number },
): StashStore => {
	const threshold = options?.compactThreshold ?? DEFAULT_COMPACT_THRESHOLD;

	return {
		load(cwd) {
			return readJournal(journalFilePath(baseDir, cwd), threshold);
		},
		add(cwd, text) {
			const item: StashItem = { id: makeId(), text, createdAt: Date.now() };
			appendLine(journalFilePath(baseDir, cwd), JSON.stringify({ op: "add", item } satisfies AddOp));
			return item;
		},
		remove(cwd, id) {
			appendLine(journalFilePath(baseDir, cwd), JSON.stringify({ op: "del", id } satisfies DelOp));
		},
	};
};

/**
 * Test fake: a faithful in-memory copy of the same interface, scoped by cwd.
 */
export const createMemoryStashStore = (): StashStore => {
	const byCwd = new Map<string, StashItem[]>();
	const list = (cwd: string): StashItem[] => byCwd.get(cwd) ?? [];

	return {
		load(cwd) {
			return [...list(cwd)].sort((a, b) => b.createdAt - a.createdAt);
		},
		add(cwd, text) {
			const item: StashItem = { id: makeId(), text, createdAt: Date.now() };
			const arr = list(cwd);
			arr.push(item);
			byCwd.set(cwd, arr);
			return item;
		},
		remove(cwd, id) {
			const arr = list(cwd);
			const idx = arr.findIndex((it) => it.id === id);
			if (idx >= 0) arr.splice(idx, 1);
		},
	};
};