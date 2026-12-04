import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const script = fileURLToPath(new URL("./save.sh", import.meta.url));

function fixture(t) {
	const root = mkdtempSync(join(tmpdir(), "growth-save-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const remote = join(root, "remote.git");
	const seed = join(root, "seed");
	const collector = join(root, "collector");
	function git(cwd, ...args) {
		const result = spawnSync("git", args, { cwd, encoding: "utf8" });
		assert.equal(result.status, 0, result.stderr);
		return result.stdout.trim();
	}
	function identity(cwd) {
		git(cwd, "config", "user.name", "Growth fixture");
		git(cwd, "config", "user.email", "fixture@example.test");
	}
	function commit(cwd, path, content) {
		writeFileSync(join(cwd, path), content);
		git(cwd, "add", "--", path);
		git(cwd, "commit", "-m", path);
		return git(cwd, "rev-parse", "HEAD");
	}
	git(root, "init", "--bare", "--initial-branch=main", remote);
	git(root, "clone", remote, seed);
	identity(seed);
	mkdirSync(join(seed, "reports"));
	mkdirSync(join(seed, "reports/dot-receipts"));
	commit(seed, "reports/status.json", "original status");
	commit(seed, "reports/bing.json", "original bing");
	git(seed, "push", "origin", "main");
	git(root, "clone", "--depth=1", pathToFileURL(remote).href, collector);
	git(collector, "checkout", "--detach");
	identity(collector);
	const snapshot = commit(collector, "reports/status.json", "updated status");
	const remoteTree = (path) => git(remote, "show", "main:" + path);
	const remoteHead = () => git(remote, "rev-parse", "main");
	const run = () => spawnSync("sh", [script], { cwd: collector, encoding: "utf8" });
	return { remote, seed, collector, git, commit, snapshot, remoteTree, remoteHead, run };
}

await test("pushes an uncontested snapshot without changing its commit", (t) => {
	const f = fixture(t);
	const result = f.run();
	assert.equal(result.status, 0, result.stderr);
	assert.equal(f.remoteHead(), f.snapshot);
});

await test("preserves an independent receipt when retrying from a shallow detached checkout", (t) => {
	const f = fixture(t);
	const competing = f.commit(f.seed, "reports/dot-receipts/other.md", "keep this receipt");
	f.git(f.seed, "push", "origin", "main");
	const result = f.run();
	assert.equal(result.status, 0, result.stderr);
	assert.equal(f.git(f.remote, "rev-parse", "main^"), competing);
	assert.equal(f.remoteTree("reports/status.json"), "updated status");
	assert.equal(f.remoteTree("reports/dot-receipts/other.md"), "keep this receipt");
});

await test("never replays an old status if a concurrent writer updated another collector file", (t) => {
	const f = fixture(t);
	const competing = f.commit(f.seed, "reports/bing.json", "newer bing");
	f.git(f.seed, "push", "origin", "main");
	const result = f.run();
	assert.notEqual(result.status, 0);
	assert.match(result.stderr, /collector report files changed/i);
	assert.equal(f.remoteHead(), competing);
	assert.equal(f.remoteTree("reports/status.json"), "original status");
	assert.equal(f.remoteTree("reports/bing.json"), "newer bing");
});

await test("does not retry a push denied while the remote ref remains unchanged", (t) => {
	const f = fixture(t);
	const hook = join(f.remote, "hooks", "pre-receive");
	writeFileSync(hook, "#!/bin/sh\necho try >> denied-attempts\nexit 1\n", { mode: 0o755 });
	const result = f.run();
	assert.notEqual(result.status, 0);
	assert.match(result.stderr, /did not advance/i);
	assert.equal(readFileSync(join(f.remote, "denied-attempts"), "utf8"), "try\n");
	assert.equal(f.remoteTree("reports/status.json"), "original status");
});

await test("does not overwrite a second concurrent update made just before retry", (t) => {
	const f = fixture(t);
	f.commit(f.seed, "reports/dot-receipts/first.md", "first receipt");
	f.git(f.seed, "push", "origin", "main");
	const second = f.commit(f.seed, "reports/dot-receipts/second.md", "second receipt");
	// A client hook advances origin just before the retry negotiates its push.
	const hook = join(f.collector, ".git", "hooks", "pre-push");
	const counter = join(f.collector, ".git", "test-push-started");
	writeFileSync(
		hook,
		'#!/bin/sh\nset -eu\nif [ -e "' +
			counter +
			'" ]; then git --git-dir="' +
			f.remote +
			'" fetch --quiet "' +
			f.seed +
			'" main && git --git-dir="' +
			f.remote +
			'" update-ref refs/heads/main ' +
			second +
			'; else touch "' +
			counter +
			'"; fi\n',
		{ mode: 0o755 },
	);
	const result = f.run();
	assert.notEqual(result.status, 0);
	assert.match(result.stderr, /retry did not save/i);
	assert.equal(f.remoteHead(), second);
	assert.equal(f.remoteTree("reports/status.json"), "original status");
	assert.equal(f.remoteTree("reports/dot-receipts/second.md"), "second receipt");
});
