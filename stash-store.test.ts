import { test } from "node:test";
import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
	createJournalStashStore,
	createMemoryStashStore,
	replay,
	resolveProjectRoot,
} from "./stash-store.ts";

const tmpDir = (prefix: string): string => mkdtempSync(join(tmpdir(), prefix));

const makeGitProject = (): string => {
	const root = tmpDir("stash-git-");
	mkdirSync(join(root, ".git"));
	return root;
};

test("replay returns empty for no lines", () => {
	assert.deepEqual(replay([]), []);
});

test("replay builds items newest first", () => {
	const items = replay([
		'{"op":"add","item":{"id":"a","text":"alpha","createdAt":1000}}',
		'{"op":"add","item":{"id":"b","text":"beta","createdAt":2000}}',
	]);
	assert.deepEqual(items.map((i) => i.id), ["b", "a"]);
});

test("replay drops deleted ids", () => {
	const items = replay([
		'{"op":"add","item":{"id":"a","text":"alpha","createdAt":1000}}',
		'{"op":"del","id":"a"}',
	]);
	assert.deepEqual(items, []);
});

test("replay keeps the last write for a duplicate id", () => {
	const items = replay([
		'{"op":"add","item":{"id":"a","text":"first","createdAt":1000}}',
		'{"op":"add","item":{"id":"a","text":"second","createdAt":2000}}',
	]);
	assert.equal(items.length, 1);
	assert.equal(items[0]?.text, "second");
});

test("replay skips malformed and blank lines", () => {
	const items = replay([
		"",
		"   ",
		"not json",
		'{"op":"unknown"}',
		'{"op":"add","item":{"id":"a","text":"ok","createdAt":1}}',
		'{"op":"del"}',
	]);
	assert.deepEqual(items.map((i) => i.id), ["a"]);
});

test("resolveProjectRoot finds the enclosing .git", () => {
	const root = makeGitProject();
	const nested = join(root, "a", "b");
	mkdirSync(nested, { recursive: true });
	assert.equal(resolveProjectRoot(nested), root);
});

test("resolveProjectRoot works when .git is a file (worktree)", () => {
	const root = tmpDir("stash-wt-");
	writeFileSync(join(root, ".git"), "gitdir: /elsewhere\n");
	assert.equal(resolveProjectRoot(root), root);
});

test("resolveProjectRoot falls back to cwd outside a repo", () => {
	const dir = tmpDir("stash-nogit-");
	assert.equal(resolveProjectRoot(dir), dir);
});

test("journal store persists an add and loads it back", () => {
	const store = createJournalStashStore(tmpDir("stash-jr-"));
	const item = store.add("/proj", "hello world");
	assert.equal(item.text, "hello world");
	assert.ok(item.id);
	assert.equal(typeof item.createdAt, "number");

	const items = store.load("/proj");
	assert.equal(items.length, 1);
	assert.equal(items[0]?.text, "hello world");
	assert.equal(items[0]?.id, item.id);
});

test("journal store removes by id", () => {
	const store = createJournalStashStore(tmpDir("stash-jrd-"));
	const keep = store.add("/proj", "keep");
	const drop = store.add("/proj", "drop");
	store.remove("/proj", drop.id);

	assert.deepEqual(store.load("/proj").map((i) => i.id), [keep.id]);
});

test("journal store isolates projects by git root", () => {
	const store = createJournalStashStore(tmpDir("stash-jp-"));
	const p1 = makeGitProject();
	const p2 = makeGitProject();
	store.add(p1, "one");
	store.add(p2, "two");

	assert.deepEqual(store.load(p1).map((i) => i.text), ["one"]);
	assert.deepEqual(store.load(p2).map((i) => i.text), ["two"]);
});

test("two store instances merge on one journal (concurrent sessions)", () => {
	const dir = tmpDir("stash-jm-");
	const s1 = createJournalStashStore(dir);
	const s2 = createJournalStashStore(dir);
	s1.add("/proj", "from one");
	s2.add("/proj", "from two");

	const texts = s1.load("/proj").map((i) => i.text).sort();
	assert.deepEqual(texts, ["from one", "from two"]);
});

test("journal store compacts away deleted lines", () => {
	const dir = tmpDir("stash-jc-");
	const store = createJournalStashStore(dir, { compactThreshold: 3 });
	const keep = store.add("/proj", "keep");
	const drop1 = store.add("/proj", "drop1");
	const drop2 = store.add("/proj", "drop2");
	store.remove("/proj", drop1.id);
	store.remove("/proj", drop2.id);

	// load triggers compaction: 3 adds + 2 dels > threshold of 3
	assert.deepEqual(store.load("/proj").map((i) => i.id), [keep.id]);

	const files = readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
	assert.equal(files.length, 1);
	const lines = readFileSync(join(dir, files[0] ?? ""), "utf-8").split("\n").filter(Boolean);
	assert.equal(lines.length, 1);
});

test("memory store round-trips and is cwd-scoped", () => {
	const store = createMemoryStashStore();
	const a = store.add("/p1", "one");
	store.add("/p2", "two");

	store.remove("/p1", a.id);
	assert.deepEqual(store.load("/p1"), []);
	assert.deepEqual(store.load("/p2").map((i) => i.text), ["two"]);
	assert.deepEqual(store.load("/nowhere"), []);
});

// basic hygiene: no temp roots leaked with a .git inside tmpdir ancestors
test("uses tmpdir that is not inside a git repo", () => {
	assert.equal(existsSync(join(tmpdir(), ".git")), false);
});