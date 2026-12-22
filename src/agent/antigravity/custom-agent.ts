import { constants } from "node:fs";
import { lstat, mkdir, open } from "node:fs/promises";
import { join } from "node:path";

export const ACP_CUSTOM_AGENT_NAME = "learnharness";
export const ACP_CUSTOM_AGENT_RELATIVE_PATH = [".agents", "agents", "learnharness.md"] as const;
export const ACP_CUSTOM_AGENT_MARKDOWN = [
	"---",
	`name: ${ACP_CUSTOM_AGENT_NAME}`,
	"description: LearnHarness managed runtime shell",
	"mainAgent: true",
	"subagent: false",
	"inheritMcp: true",
	"inheritCustomizations: false",
	"excludeDefaultComponents: true",
	"tools: []",
	"---",
	"You are running inside LearnHarness. Follow the appended session instructions and use only the LearnHarness tools declared in this session. Never invoke unrelated built-in tools such as `manage_task`, `list_resources`, or `read_resource`.",
].join("\n") + "\n";

const CUSTOM_AGENT_ERROR = "Antigravity could not prepare its custom agent profile. Check your system's temporary directory and retry.";
const OPEN_FLAGS = constants.O_WRONLY | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0);

function errorCode(error: unknown): string | undefined {
	return (error as NodeJS.ErrnoException | undefined)?.code;
}

function isPrivateEntry(stat: { uid: number; mode: number }): boolean {
	return typeof process.getuid !== "function" || (stat.uid === process.getuid() && (stat.mode & 0o077) === 0);
}

async function ensurePrivateDirectory(path: string): Promise<void> {
	const stat = await lstat(path).catch(error => {
		if (errorCode(error) === "ENOENT") return undefined;
		throw error;
	});
	if (!stat) {
		await mkdir(path, { mode: 0o700 });
		return;
	}
	if (!stat.isDirectory() || stat.isSymbolicLink() || !isPrivateEntry(stat)) {
		throw new Error("Not a private custom agent directory");
	}
}

async function assertPrivateFile(path: string): Promise<void> {
	const stat = await lstat(path).catch(error => {
		if (errorCode(error) === "ENOENT") return undefined;
		throw error;
	});
	if (!stat) return;
	if (!stat.isFile() || stat.isSymbolicLink() || !isPrivateEntry(stat)) {
		throw new Error("Not a private custom agent file");
	}
}

/** Writes the managed lean ACP custom agent profile into a session workspace. */
export async function writeAcpCustomAgent(workspaceDir: string): Promise<string> {
	try {
		const agentsRoot = join(workspaceDir, ACP_CUSTOM_AGENT_RELATIVE_PATH[0]);
		const agentsDir = join(agentsRoot, ACP_CUSTOM_AGENT_RELATIVE_PATH[1]);
		const filePath = join(agentsDir, ACP_CUSTOM_AGENT_RELATIVE_PATH[2]);
		await ensurePrivateDirectory(workspaceDir);
		await ensurePrivateDirectory(agentsRoot);
		await ensurePrivateDirectory(agentsDir);
		await assertPrivateFile(filePath);
		const handle = await open(filePath, OPEN_FLAGS, 0o600);
		try {
			const opened = await handle.stat();
			if (!opened.isFile() || !isPrivateEntry(opened)) {
				throw new Error("Not a private custom agent file");
			}
			await handle.truncate(0);
			const payload = Buffer.from(ACP_CUSTOM_AGENT_MARKDOWN, "utf8");
			let written = 0;
			while (written < payload.byteLength) {
				const { bytesWritten } = await handle.write(payload, written, payload.byteLength - written, written);
				if (bytesWritten <= 0) throw new Error("Incomplete custom agent write");
				written += bytesWritten;
			}
		} finally {
			await handle.close();
		}
		return filePath;
	} catch {
		throw new Error(CUSTOM_AGENT_ERROR);
	}
}
