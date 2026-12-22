import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

import { buildAcpPromptBlocks, isLearnHarnessPermissionRequest } from "../src/agent/antigravity/acp-agent.ts";
import { AcpClient } from "../src/agent/antigravity/acp-client.ts";
import { resolveAntigravityBinary } from "../src/agent/antigravity/binary.ts";
import { inspectAntigravityInstallation } from "../src/agent/antigravity/installation.ts";
import { modelFromAntigravityOffer } from "../src/agent/antigravity/catalog.ts";
import { ensureNonEmptyAcpPrompt, hasAcpPromptContent, toAcpPromptBlocks } from "../src/agent/antigravity/transcript.ts";
import { ANTIGRAVITY_MINIMUM_VERSION } from "../src/core/contracts/antigravity.ts";

test("resolveAntigravityBinary finds agy.exe in Windows LOCALAPPDATA\\agy\\bin", () => {
	const target = "C:\\Users\\dev\\AppData\\Local\\agy\\bin\\agy.exe";
	const found = resolveAntigravityBinary({
		env: { PATH: "", LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local" },
		platform: "win32",
		homeDir: "C:\\Users\\dev",
		isExecutable: (p) => p === target,
	});
	assert.equal(found, target);
});

test("inspectAntigravityInstallation classifies version states", async () => {
	const missing = await inspectAntigravityInstallation(() => null);
	assert.equal(missing.state, "not-found");

	const ok = await inspectAntigravityInstallation(
		() => "/usr/local/bin/agy",
		async () => "1.6.1\n",
	);
	assert.equal(ok.state, "meets-minimum");
	assert.equal(ok.version, "1.6.1");
	assert.equal(ok.minimumVersion, ANTIGRAVITY_MINIMUM_VERSION);

	const old = await inspectAntigravityInstallation(
		() => "/usr/local/bin/agy",
		async () => "1.4.0\n",
	);
	assert.equal(old.state, "update-required");
	assert.equal(old.version, "1.4.0");
});

test("toAcpPromptBlocks preserves text and images", () => {
	const blocks = toAcpPromptBlocks([
		{
			role: "user",
			content: [
				{ type: "text", text: "What is in this diagram?" },
				{ type: "image", data: "AAAA", mimeType: "image/png" },
			],
			timestamp: 1,
		},
	]);
	assert.deepEqual(blocks, [
		{ type: "text", text: "What is in this diagram?" },
		{ type: "image", data: "AAAA", mimeType: "image/png" },
	]);
});

test("permission requires the exact registered MCP tool name, never the displayed title", () => {
	const tools = [{ name: "ask_user_question" }];
	assert.equal(isLearnHarnessPermissionRequest({ toolCall: { name: "mcp_learnharness_ask_user_question" } }, tools), true);
	assert.equal(isLearnHarnessPermissionRequest({ toolCall: { name: "mcp_learnharness_ask_user_question_extra" } }, tools), false);
	assert.equal(isLearnHarnessPermissionRequest({ toolCall: { name: "mcp_learnharness_probe" } }, tools), false);
	assert.equal(isLearnHarnessPermissionRequest({ toolCall: { title: "Run mcp_learnharness_ask_user_question" } }, tools), false);
	assert.equal(isLearnHarnessPermissionRequest({ toolCall: { name: "ls" } }, tools), false);
	assert.equal(isLearnHarnessPermissionRequest({ toolCall: { name: "run_command", title: "Run mcp_learnharness_ask_user_question" } }, tools), false);
	assert.equal(isLearnHarnessPermissionRequest({ toolCall: { name: "mcp_learnharness_ask_user_question", title: "Run mcp_learnharness_other" } }, [...tools, { name: "other" }]), false);
	assert.equal(isLearnHarnessPermissionRequest({ toolCall: { name: "mcp_learnharness_ask_user_question", title: "Run mcp_learnharness_ask_user_question" } }, tools), true);
});

test("AcpClient replies to session/request_permission for both string and numeric JSON-RPC ids", async t => {
	const previousEnv = process.env.LH_AGY_DIAGNOSTICS;
	process.env.LH_AGY_DIAGNOSTICS = "1";
	t.after(() => { if (previousEnv === undefined) delete process.env.LH_AGY_DIAGNOSTICS; else process.env.LH_AGY_DIAGNOSTICS = previousEnv; });
	const logs = t.mock.method(console, "error", () => {});
	const stdin = new PassThrough();
	const stdout = new PassThrough();
	const stderr = new PassThrough();
	const child = Object.assign(new EventEmitter(), {
		stdin,
		stdout,
		stderr,
		kill: () => true,
	}) as unknown as ChildProcessWithoutNullStreams;

	const written: string[] = [];
	stdin.on("data", (chunk: Buffer) => {
		written.push(chunk.toString("utf8"));
	});

	const client = new AcpClient(child, params => isLearnHarnessPermissionRequest(params, [{ name: "ask_user_question" }]));

	stdout.write(`${JSON.stringify({
		jsonrpc: "2.0",
		id: "1",
		method: "session/request_permission",
		params: {
			toolCall: { name: "mcp_learnharness_ask_user_question" },
			options: [{ optionId: "always", kind: "allow_always" }, { optionId: "allow", kind: "allow_once" }],
		},
	})}\n`);

	stdout.write(`${JSON.stringify({
		jsonrpc: "2.0",
		id: 2,
		method: "session/request_permission",
		params: {
			toolCall: { name: "run_command" },
			options: [
				{ optionId: "allow", kind: "allow_once" },
				{ optionId: "deny", kind: "reject_once" },
			],
		},
	})}\n`);

	stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "session/request_permission", params: { toolCall: { name: "mcp_learnharness_ask_user_question" }, options: [{ optionId: "always", kind: "allow_always" }] } })}\n`);
	await new Promise((resolve) => setTimeout(resolve, 25));
	client.close();

	const replies = written.join("").trim().split("\n").map((line) => JSON.parse(line) as { id: string | number; result: { outcome: { outcome: string; optionId?: string } } });
	assert.equal(replies.length, 3);
	assert.strictEqual(replies[0]?.id, "1");
	assert.deepEqual(replies[0]?.result.outcome, { outcome: "selected", optionId: "allow" });
	assert.strictEqual(replies[1]?.id, 2);
	assert.deepEqual(replies[1]?.result.outcome, { outcome: "selected", optionId: "deny" });
	assert.deepEqual(replies[2]?.result.outcome, { outcome: "cancelled" });
	assert.deepEqual(logs.mock.calls.map(call => call.arguments), [[`[agy-diag] acp.permissions ${JSON.stringify({ callbacks: 3, allowed: 2, rejected: 1, selectedAllow: 1, selectedReject: 1, cancelled: 1 })}`]]);
});

test("buildAcpPromptBlocks converts custom subagent-steer markers and skips UI-only plan blocks", () => {
	const steerBlocks = buildAcpPromptBlocks([
		{
			id: "msg_steer",
			role: "custom",
			customType: "subagent-steer",
			content: "The figure is ready: Figure 1.",
			display: true,
			details: {},
			timestamp: 1,
		},
	]);
	assert.deepEqual(steerBlocks, [{ type: "text", text: "The figure is ready: Figure 1." }]);
	assert.equal(hasAcpPromptContent(steerBlocks), true);

	const uiOnlyBlocks = buildAcpPromptBlocks([
		{
			id: "msg_plan",
			role: "custom",
			customType: "plan-block",
			content: "",
			display: true,
			details: {},
			timestamp: 2,
		},
	]);
	assert.deepEqual(uiOnlyBlocks, []);
	assert.equal(hasAcpPromptContent(uiOnlyBlocks), false);
	assert.deepEqual(ensureNonEmptyAcpPrompt(uiOnlyBlocks), [{ type: "text", text: "Continue." }]);
});

test("runVisualMaker routes Antigravity render_svg previews through session/resume prompts instead of MCP tool images", { timeout: 10000 }, async () => {
	const { runVisualMaker } = await import("../src/agent/subagents/visual-maker.ts");
	const { rejectAntigravityStream } = await import("../src/agent/antigravity/provider.ts");

	const sampleSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80" viewBox="0 0 120 80"><rect width="120" height="80" fill="white"/><circle cx="60" cy="40" r="20" fill="black"/></svg>`;
	const editedSvg = sampleSvg.replace(`fill="black"`, `fill="red"`);
	// 1x1 valid PNG
	const tinyPng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
	let renderCalls = 0;
	let spawnTurn = 0;

	const fakeAcpScript = `
		const readline = require("node:readline");
		const rl = readline.createInterface({ input: process.stdin });
		let mcpUrl = null;
		let mcpAuth = null;
		const turn = Number(process.env.FAKE_TURN || "0");
		let activePromptId = null;
		const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
		async function callMcp(method, params) {
			const res = await fetch(mcpUrl, {
				method: "POST",
				headers: { "Content-Type": "application/json", Authorization: mcpAuth },
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
			});
			return res.json();
		}
		function assertTextOnlyPreview(result) {
			const content = result?.result?.content;
			if (!Array.isArray(content) || content.some((c) => c.type === "image")) {
				throw new Error("render_svg must not return an inline MCP image block");
			}
			const text = content.filter((c) => c.type === "text").map((c) => c.text).join("\\n");
			if (!/next message/i.test(text)) {
				throw new Error("render_svg must indicate image follows in the next message");
			}
		}
		rl.on("line", async (line) => {
			let msg;
			try {
				msg = JSON.parse(line);
				if (msg.method === "initialize") {
					send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server", version: "1.6.1" }, agentCapabilities: { promptCapabilities: { image: true }, mcpCapabilities: { http: true }, sessionCapabilities: { resume: {}, close: {} } } } });
				} else if (msg.method === "session/new" || msg.method === "session/resume") {
					const srv = msg.params.mcpServers[0];
					mcpUrl = srv.url;
					mcpAuth = srv.headers.find((h) => h.name === "Authorization").value;
					await callMcp("tools/list", {});
					send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess_vm", configOptions: [{ id: "model", type: "select", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Gemini Neon" }] }] } });
				} else if (msg.method === "session/set_model" || msg.method === "session/close") {
					send({ jsonrpc: "2.0", id: msg.id, result: {} });
				} else if (msg.method === "session/cancel") {
					if (activePromptId !== null) {
						const id = activePromptId;
						activePromptId = null;
						send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled", usage: { inputTokens: 10, outputTokens: 5 } } });
					}
				} else if (msg.method === "session/prompt") {
					activePromptId = msg.id;
					if (turn === 1) {
						await callMcp("tools/call", { name: "write_svg", arguments: { svg: ${JSON.stringify(sampleSvg)} } });
						assertTextOnlyPreview(await callMcp("tools/call", { name: "render_svg", arguments: {} }));
					} else if (turn === 2) {
						if (!msg.params.prompt.some((c) => c.type === "image" && c.mimeType === "image/png" && typeof c.data === "string" && c.data.length > 0)) {
							throw new Error("second session/prompt missing rendered PNG image block");
						}
						await callMcp("tools/call", { name: "edit_svg", arguments: { old_text: 'fill="black"', new_text: 'fill="red"' } });
						assertTextOnlyPreview(await callMcp("tools/call", { name: "render_svg", arguments: {} }));
					} else {
						if (!msg.params.prompt.some((c) => c.type === "image" && c.mimeType === "image/png" && typeof c.data === "string" && c.data.length > 0)) {
							throw new Error("third session/prompt missing updated PNG image block");
						}
						send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess_vm", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Verified updated circle diagram." } } } });
						activePromptId = null;
						send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 12, outputTokens: 6 } } });
					}
				}
			} catch (err) {
				if (msg?.id !== undefined) send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: String(err) } });
			}
		});
	`;

	const result = await runVisualMaker(
		{ brief: "Draw a circle" },
		{
			engine: {
				model: modelFromAntigravityOffer({ id: "gemini-4-neon", name: "Gemini Neon" }),
				streamFn: rejectAntigravityStream,
				level: "medium",
			},
			headless: {
				unavailableReason: () => null,
				renderSvg: async () => {
					renderCalls++;
					return tinyPng;
				},
				renderPdfPages: async () => [],
				screenshotDemo: async () => tinyPng,
			} as never,
			runAcp: (_args, options) => spawn(process.execPath, ["-e", fakeAcpScript], { cwd: options.cwd, env: { ...options.env, FAKE_TURN: String(++spawnTurn) }, stdio: ["pipe", "pipe", "pipe"] }),
		},
	);

	assert.equal(result.svg, editedSvg);
	assert.equal(result.notes, "Verified updated circle diagram.");
	assert.equal(renderCalls, 2);
	assert.equal(spawnTurn, 3);
});

test("runVisualMaker routes Antigravity crop_page previews through session/resume prompts instead of MCP tool images", { timeout: 10000 }, async () => {
	const { runVisualMaker, LEARNER_IMAGE_HREF } = await import("../src/agent/subagents/visual-maker.ts");
	const { rejectAntigravityStream } = await import("../src/agent/antigravity/provider.ts");

	const tinyPng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
	const sampleSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="30" viewBox="0 0 40 30"><image href="${LEARNER_IMAGE_HREF}" x="0" y="0" width="40" height="30"/></svg>`;
	let cropCalls = 0;
	let spawnTurn = 0;

	const fakeAcpScript = `
		const readline = require("node:readline");
		const rl = readline.createInterface({ input: process.stdin });
		let mcpUrl = null;
		let mcpAuth = null;
		const turn = Number(process.env.FAKE_TURN || "0");
		let activePromptId = null;
		const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
		async function callMcp(method, params) {
			const res = await fetch(mcpUrl, {
				method: "POST",
				headers: { "Content-Type": "application/json", Authorization: mcpAuth },
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
			});
			return res.json();
		}
		rl.on("line", async (line) => {
			let msg;
			try {
				msg = JSON.parse(line);
				if (msg.method === "initialize") {
					send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server", version: "1.6.1" }, agentCapabilities: { promptCapabilities: { image: true }, mcpCapabilities: { http: true }, sessionCapabilities: { resume: {}, close: {} } } } });
				} else if (msg.method === "session/new" || msg.method === "session/resume") {
					const srv = msg.params.mcpServers[0];
					mcpUrl = srv.url;
					mcpAuth = srv.headers.find((h) => h.name === "Authorization").value;
					await callMcp("tools/list", {});
					send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess_crop", configOptions: [{ id: "model", type: "select", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Gemini Neon" }] }] } });
				} else if (msg.method === "session/set_model" || msg.method === "session/close") {
					send({ jsonrpc: "2.0", id: msg.id, result: {} });
				} else if (msg.method === "session/cancel") {
					if (activePromptId !== null) {
						const id = activePromptId;
						activePromptId = null;
						send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled", usage: { inputTokens: 8, outputTokens: 4 } } });
					}
				} else if (msg.method === "session/prompt") {
					activePromptId = msg.id;
					if (turn === 1) {
						const cropped = await callMcp("tools/call", { name: "crop_page", arguments: { x: 0, y: 0, width: 40, height: 30 } });
						const content = cropped?.result?.content;
						if (!Array.isArray(content) || content.some((c) => c.type === "image")) {
							throw new Error("crop_page must not return an inline MCP image block");
						}
						if (!content.some((c) => c.type === "text" && /follows in the next message/i.test(c.text))) {
							throw new Error("crop_page must indicate crop follows in the next message");
						}
					} else if (turn === 2) {
						if (!msg.params.prompt.some((c) => c.type === "image" && c.mimeType === "image/png" && c.data.length > 0)) {
							throw new Error("crop_page preview missing in resumed prompt");
						}
						await callMcp("tools/call", { name: "write_svg", arguments: { svg: ${JSON.stringify(sampleSvg)} } });
						await callMcp("tools/call", { name: "render_svg", arguments: {} });
					} else {
						if (!msg.params.prompt.some((c) => c.type === "image" && c.mimeType === "image/png" && c.data.length > 0)) {
							throw new Error("render_svg preview missing in resumed prompt");
						}
						send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess_crop", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Verified annotated crop." } } } });
						activePromptId = null;
						send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5 } } });
					}
				}
			} catch (err) {
				if (msg?.id !== undefined) send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: String(err) } });
			}
		});
	`;

	const result = await runVisualMaker(
		{
			brief: "Annotate crop",
			pdf: {
				path: "slides.pdf",
				page: 1,
				pageImage: { path: "slides.pdf", snapshotId: "page-1", page: 1, data: tinyPng.toString("base64"), mimeType: "image/png", width: 100, height: 100 },
				crop: async () => {
					cropCalls++;
					return { path: "slides.pdf", snapshotId: "crop-1", page: 1, crop: { x: 0, y: 0, width: 40, height: 30 }, data: tinyPng.toString("base64"), mimeType: "image/png", width: 40, height: 30 };
				},
				imageFor: () => undefined,
				close: async () => {},
			},
		},
		{
			engine: {
				model: modelFromAntigravityOffer({ id: "gemini-4-neon", name: "Gemini Neon" }),
				streamFn: rejectAntigravityStream,
				level: "medium",
			},
			headless: {
				unavailableReason: () => null,
				renderSvg: async () => tinyPng,
				renderPdfPages: async () => [],
				screenshotDemo: async () => tinyPng,
			} as never,
			runAcp: (_args, options) => spawn(process.execPath, ["-e", fakeAcpScript], { cwd: options.cwd, env: { ...options.env, FAKE_TURN: String(++spawnTurn) }, stdio: ["pipe", "pipe", "pipe"] }),
		},
	);

	assert.equal(cropCalls, 1);
	assert.equal(spawnTurn, 3);
	assert.equal(result.notes, "Verified annotated crop.");
	assert.equal(result.svg, sampleSvg);
	assert.equal(result.image?.snapshotId, "crop-1");
});
