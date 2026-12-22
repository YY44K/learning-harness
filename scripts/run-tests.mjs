/** Cross-platform test runner for Windows and Linux without POSIX shell syntax or globbing. */
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { constants as osConstants } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(import.meta.dirname, "..");
const testsDir = path.join(root, "tests");
const TEST_FILE_PATTERN = /\.test\.tsx?$/;

function discoverTests(dir) {
	return readdirSync(dir, { withFileTypes: true })
		.filter((entry) => entry.isFile() && TEST_FILE_PATTERN.test(entry.name))
		.map((entry) => path.posix.join("tests", entry.name))
		.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

const extraArgs = process.argv.slice(2);
const targets = extraArgs.length > 0 ? extraArgs : discoverTests(testsDir);

if (targets.length === 0) {
	console.error("No test files found in tests/");
	process.exitCode = 1;
} else {
	const tsxCli = fileURLToPath(import.meta.resolve("tsx/cli"));
	const result = spawnSync(process.execPath, [tsxCli, "--test", ...targets], {
		cwd: root,
		env: { ...process.env, NODE_ENV: "test" },
		stdio: "inherit",
	});
	if (result.error) {
		console.error(result.error);
		process.exitCode = 1;
	} else if (result.signal) {
		process.exitCode = 128 + (osConstants.signals[result.signal] ?? 1);
	} else {
		process.exitCode = result.status ?? 1;
	}
}
