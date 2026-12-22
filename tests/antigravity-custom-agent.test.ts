import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	ACP_CUSTOM_AGENT_MARKDOWN,
	ACP_CUSTOM_AGENT_NAME,
	ACP_CUSTOM_AGENT_RELATIVE_PATH,
	writeAcpCustomAgent,
} from "../src/agent/antigravity/custom-agent.ts";

function isLinkPermissionError(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException | undefined)?.code;
	return code === "EPERM" || code === "EACCES";
}

function assertCleanAgentError(error: unknown, forbiddenPaths: readonly string[]): void {
	assert.ok(error instanceof Error);
	assert.match(error.message, /Antigravity.*custom agent/i);
	for (const forbidden of [...forbiddenPaths, ".agents", "learnharness.md"]) {
		assert.equal(error.message.includes(forbidden), false, `error leaked ${forbidden}`);
	}
}

async function withWorkspace(fn: (root: string, workspace: string) => Promise<void>): Promise<void> {
	const root = await mkdtemp(join(tmpdir(), "lh-agy-custom-agent-"));
	const workspace = join(root, "workspace");
	await mkdir(workspace, { mode: 0o700 });
	try {
		await fn(root, workspace);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

test("ACP_CUSTOM_AGENT_MARKDOWN declares the locked lean frontmatter without disallowedTools", () => {
	assert.equal(ACP_CUSTOM_AGENT_NAME, "learnharness");
	assert.deepEqual(ACP_CUSTOM_AGENT_RELATIVE_PATH, [".agents", "agents", "learnharness.md"]);
	assert.doesNotMatch(ACP_CUSTOM_AGENT_MARKDOWN, /\r/);

	const match = /^---\n([\s\S]*?)\n---\n([\s\S]+)$/.exec(ACP_CUSTOM_AGENT_MARKDOWN);
	assert.ok(match, "expected LF frontmatter block followed by agent body");
	const frontmatter = match[1]!;
	const body = match[2]!;
	const lines = frontmatter.split("\n");
	for (const expected of [
		"name: learnharness",
		"mainAgent: true",
		"subagent: false",
		"inheritMcp: true",
		"inheritCustomizations: false",
		"excludeDefaultComponents: true",
		"tools: []",
	]) {
		assert.ok(lines.includes(expected), `missing frontmatter entry: ${expected}`);
	}
	assert.doesNotMatch(frontmatter, /\bdisallowedTools\b/);
	assert.ok(body.trim().length > 0);
});

test("writeAcpCustomAgent writes exact bytes, returns the target path, is idempotent, and overwrites stale content", async () => {
	await withWorkspace(async (_root, workspace) => {
		const expectedPath = join(workspace, ...ACP_CUSTOM_AGENT_RELATIVE_PATH);
		const first = await writeAcpCustomAgent(workspace);
		assert.equal(first, expectedPath);
		assert.equal(await readFile(expectedPath, "utf8"), ACP_CUSTOM_AGENT_MARKDOWN);

		const second = await writeAcpCustomAgent(workspace);
		assert.equal(second, expectedPath);
		assert.equal(await readFile(expectedPath, "utf8"), ACP_CUSTOM_AGENT_MARKDOWN);

		await writeFile(expectedPath, "stale agent profile", { mode: 0o600 });
		const third = await writeAcpCustomAgent(workspace);
		assert.equal(third, expectedPath);
		assert.equal(await readFile(expectedPath, "utf8"), ACP_CUSTOM_AGENT_MARKDOWN);
	});
});

test("writeAcpCustomAgent rejects non-directory parents and a directory at the target file path without leaking paths", async () => {
	await withWorkspace(async (_root, workspace) => {
		const agentsDir = join(workspace, ".agents");
		await writeFile(agentsDir, "blocker");
		await assert.rejects(() => writeAcpCustomAgent(workspace), error => {
			assertCleanAgentError(error, [workspace, agentsDir]);
			return true;
		});
		assert.equal(await readFile(agentsDir, "utf8"), "blocker");
		await rm(agentsDir);

		await mkdir(agentsDir, { mode: 0o700 });
		const subDir = join(agentsDir, "agents");
		await writeFile(subDir, "blocker");
		await assert.rejects(() => writeAcpCustomAgent(workspace), error => {
			assertCleanAgentError(error, [workspace, subDir]);
			return true;
		});
		assert.equal(await readFile(subDir, "utf8"), "blocker");
		await rm(subDir);

		await mkdir(subDir, { mode: 0o700 });
		const targetFile = join(subDir, "learnharness.md");
		await mkdir(targetFile, { mode: 0o700 });
		await assert.rejects(() => writeAcpCustomAgent(workspace), error => {
			assertCleanAgentError(error, [workspace, targetFile]);
			return true;
		});
		assert.ok((await lstat(targetFile)).isDirectory());
	});
});

for (const kind of ["workspace", ".agents", ".agents/agents"] as const) {
	test(`writeAcpCustomAgent rejects a symlinked ${kind} directory without leaking paths`, async t => {
		await withWorkspace(async (root, workspace) => {
			const outside = join(root, "outside");
			await mkdir(outside, { mode: 0o700 });
			const linkTarget = kind === "workspace"
				? join(root, "linked-workspace")
				: kind === ".agents"
					? join(workspace, ".agents")
					: join(workspace, ".agents", "agents");
			if (kind === ".agents/agents") await mkdir(join(workspace, ".agents"), { mode: 0o700 });
			const linkType = process.platform === "win32" ? "junction" : "dir";
			try {
				await symlink(outside, linkTarget, linkType);
			} catch (error) {
				if (isLinkPermissionError(error)) {
					t.skip("directory symlinks require extra rights on this machine");
					return;
				}
				throw error;
			}
			const passedWorkspace = kind === "workspace" ? linkTarget : workspace;
			await assert.rejects(() => writeAcpCustomAgent(passedWorkspace), error => {
				assertCleanAgentError(error, [root, outside, passedWorkspace, linkTarget]);
				return true;
			});
			assert.deepEqual(await readdir(outside), []);
		});
	});
}

test("writeAcpCustomAgent rejects a symlinked learnharness.md without modifying the target or leaking paths", async t => {
	await withWorkspace(async (root, workspace) => {
		const outside = join(root, "outside.md");
		await writeFile(outside, "outside sentinel", { mode: 0o600 });
		const agentsDir = join(workspace, ".agents");
		const subDir = join(agentsDir, "agents");
		await mkdir(agentsDir, { mode: 0o700 });
		await mkdir(subDir, { mode: 0o700 });
		const targetFile = join(subDir, "learnharness.md");
		try {
			await symlink(outside, targetFile, "file");
		} catch (error) {
			if (isLinkPermissionError(error)) {
				t.skip("file symlinks require extra rights on this machine");
				return;
			}
			throw error;
		}
		await assert.rejects(() => writeAcpCustomAgent(workspace), error => {
			assertCleanAgentError(error, [root, outside, workspace, targetFile]);
			return true;
		});
		assert.equal(await readFile(outside, "utf8"), "outside sentinel");
	});
});

test("writeAcpCustomAgent enforces private POSIX modes on directories and profile file", { skip: process.platform === "win32" }, async () => {
	const { chmod } = await import("node:fs/promises");
	await withWorkspace(async (_root, workspace) => {
		const targetFile = await writeAcpCustomAgent(workspace);
		const agentsDir = join(workspace, ".agents");
		const subDir = join(agentsDir, "agents");
		assert.equal((await lstat(agentsDir)).mode & 0o777, 0o700);
		assert.equal((await lstat(subDir)).mode & 0o777, 0o700);
		assert.equal((await lstat(targetFile)).mode & 0o777, 0o600);

		for (const [path, badMode, restoreMode] of [
			[workspace, 0o755, 0o700],
			[agentsDir, 0o710, 0o700],
			[subDir, 0o755, 0o700],
			[targetFile, 0o644, 0o600],
			[targetFile, 0o604, 0o600],
		] as const) {
			await chmod(path, badMode);
			try {
				await assert.rejects(() => writeAcpCustomAgent(workspace), error => {
					assertCleanAgentError(error, [workspace, path]);
					return true;
				});
			} finally {
				await chmod(path, restoreMode);
			}
		}
	});
});
