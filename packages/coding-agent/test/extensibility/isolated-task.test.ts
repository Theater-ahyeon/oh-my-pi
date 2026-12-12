import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as natives from "@oh-my-pi/pi-natives";
import { removeWithRetries, setWorktreesDir, TempDir } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as judgmentBridge from "@oh-my-pi/pi-coding-agent/eval/judgment-bridge";
import { ExtensionRunner, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { spawnIsolatedTask } from "@oh-my-pi/pi-coding-agent/task/isolated-task";
import { READ_ONLY_TOOL_NAMES } from "@oh-my-pi/pi-coding-agent/task/read-only-policy";
import * as structuredSubagent from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import {
	type EffectiveSubagentPolicy,
	resolveEffectiveSubagentPolicy,
	type StructuredSubagentRequest,
	type StructuredSubagentResult,
} from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import { cleanupIsolation, type IsolationHandle } from "@oh-my-pi/pi-coding-agent/task/worktree";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { noopContextActions, noopExtensionActions } from "../helpers/sdk-bare-session";

function runGit(cwd: string, args: string[]): void {
	const result = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
	if (result.exitCode !== 0) {
		throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
	}
}

async function initCommittedGitRepo(dir: string): Promise<void> {
	await fs.mkdir(dir, { recursive: true });
	runGit(dir, ["init", "-q"]);
	runGit(dir, ["config", "user.email", "test@example.com"]);
	runGit(dir, ["config", "user.name", "Test"]);
	await Bun.write(path.join(dir, "README.md"), "initial\n");
	runGit(dir, ["add", "README.md"]);
	runGit(dir, ["commit", "-q", "-m", "init"]);
}

function makeToolSession(cwd: string): ToolSession {
	const authStorage = createInMemoryAuthStorage();
	const modelRegistry = new ModelRegistry(authStorage, "/nonexistent/isolated-task-models.yml");
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({ "task.isolation.enabled": false }),
		modelRegistry,
		getSessionAgents: () => [
			{
				name: "task",
				description: "test task",
				systemPrompt: "test",
				source: "project",
				spawns: "*",
			},
			{
				name: "mixed-writer",
				description: "test writer",
				systemPrompt: "test",
				source: "project",
				tools: ["read", "write", "edit", "bash", "grep"],
				spawns: "*",
			},
		],
	};
}

function makeSubagentResult(overrides: Partial<StructuredSubagentResult["result"]> = {}): StructuredSubagentResult {
	return {
		result: {
			index: 0,
			id: "0-task",
			agent: "task",
			agentSource: "project",
			task: "prompt",
			exitCode: 0,
			output: "done",
			stderr: "",
			truncated: false,
			durationMs: 12,
			tokens: 42,
			requests: 1,
			usage: {
				input: 30,
				output: 12,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 42,
				cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
			},
			...overrides,
		},
		policy: {} as EffectiveSubagentPolicy,
		mergeSummary: "",
		changesApplied: null,
		artifactsDir: "/tmp/unused",
		temporaryArtifacts: false,
	};
}

describe("spawnIsolatedTask and readOnly subagent policy", () => {
	let tempDir: TempDir;
	const retainedHandles: IsolationHandle[] = [];

	beforeEach(() => {
		tempDir = TempDir.createSync("omp-isolated-task-");
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		setWorktreesDir(undefined);
		while (retainedHandles.length > 0) {
			const handle = retainedHandles.pop();
			if (handle) {
				await cleanupIsolation(handle).catch(() => undefined);
			}
		}
		await removeWithRetries(tempDir.path());
	});

	it("enforces READ_ONLY_TOOL_NAMES intersection and clears spawns when readOnly is true", async () => {
		const session = makeToolSession(tempDir.path());

		const policyFromExplicit = await resolveEffectiveSubagentPolicy({
			session,
			invocationKind: "task",
			assignment: "audit",
			agent: "mixed-writer",
			tools: ["read", "write", "bash", "grep", "yield"],
			readOnly: true,
		});
		expect(policyFromExplicit.readOnly).toBe(true);
		expect(policyFromExplicit.effectiveAgent.tools).toEqual(["read", "grep", "yield"]);
		expect(policyFromExplicit.effectiveAgent.spawns).toBeUndefined();
		expect(policyFromExplicit.effectiveAgent.prewalk).toBeUndefined();

		const policyFromWildcard = await resolveEffectiveSubagentPolicy({
			session,
			invocationKind: "task",
			assignment: "inspect",
			agent: "task",
			readOnly: true,
		});
		expect(policyFromWildcard.effectiveAgent.tools?.length).toBeGreaterThan(0);
		expect(policyFromWildcard.effectiveAgent.tools?.every(tool => READ_ONLY_TOOL_NAMES.has(tool))).toBe(true);
		expect(policyFromWildcard.effectiveAgent.spawns).toBeUndefined();
	});

	it("fails fast when worktree: true is requested in a non-git directory", async () => {
		const nonGit = tempDir.join("not-a-repo");
		await fs.mkdir(nonGit, { recursive: true });
		const spawnSpy = vi.spyOn(structuredSubagent, "runStructuredSubagent");

		const result = await spawnIsolatedTask({ prompt: "edit something", worktree: true }, makeToolSession(nonGit));
		expect(result.ok).toBe(false);
		expect(result.error).toContain("Git repository");
		expect(spawnSpy).not.toHaveBeenCalled();
	});

	it("captures real worktree delta patch and cleans up when keepWorktree is false", async () => {
		vi.spyOn(natives, "isoResolve").mockResolvedValue({
			kind: natives.IsoBackendKind.Rcopy,
			candidates: [natives.IsoBackendKind.Rcopy],
			fellBack: false,
			reason: undefined,
		});
		setWorktreesDir(tempDir.join("worktrees"));

		const repo = tempDir.join("repo");
		await initCommittedGitRepo(repo);
		const session = makeToolSession(repo);

		let observedWorktreeDir = "";
		vi.spyOn(structuredSubagent, "runStructuredSubagent").mockImplementation(
			async (request: StructuredSubagentRequest) => {
				observedWorktreeDir = request.session.cwd;
				expect(request.isolation?.requested).toBe(false);
				await Bun.write(path.join(request.session.cwd, "README.md"), "modified in worktree\n");
				return makeSubagentResult({ output: "updated README" });
			},
		);

		const cleaned = await spawnIsolatedTask({ prompt: "update readme", worktree: true }, session);
		expect(cleaned).toMatchObject({ ok: true, outputText: "updated README" });
		expect(cleaned.patch).toContain("modified in worktree");
		expect(cleaned.worktreePath).toBeUndefined();
		expect(await Bun.file(path.join(repo, "README.md")).text()).toBe("initial\n");
		await expect(fs.stat(observedWorktreeDir)).rejects.toThrow();
	}, 60_000);

	it("preserves worktreePath when keepWorktree is true", async () => {
		vi.spyOn(natives, "isoResolve").mockResolvedValue({
			kind: natives.IsoBackendKind.Rcopy,
			candidates: [natives.IsoBackendKind.Rcopy],
			fellBack: false,
			reason: undefined,
		});
		setWorktreesDir(tempDir.join("worktrees"));

		const repo = tempDir.join("repo");
		await initCommittedGitRepo(repo);
		const session = makeToolSession(repo);

		vi.spyOn(structuredSubagent, "runStructuredSubagent").mockImplementation(
			async (request: StructuredSubagentRequest) => {
				await Bun.write(path.join(request.session.cwd, "README.md"), "kept in worktree\n");
				return makeSubagentResult({ output: "updated README" });
			},
		);

		const kept = await spawnIsolatedTask({ prompt: "update readme", worktree: true, keepWorktree: true }, session);
		expect(kept).toMatchObject({ ok: true });
		expect(kept.worktreePath).toBeDefined();
		expect(kept.patch).toContain("kept in worktree");
		if (kept.worktreePath) {
			retainedHandles.push({
				mergedDir: kept.worktreePath,
				backend: natives.IsoBackendKind.Rcopy,
				fellBack: false,
				fallbackReason: null,
			});
			expect(await Bun.file(path.join(kept.worktreePath, "README.md")).text()).toBe("kept in worktree\n");
		}
	}, 60_000);

	it("omits worktreePath and cleans up when keepWorktree is true and subagent throws", async () => {
		vi.spyOn(natives, "isoResolve").mockResolvedValue({
			kind: natives.IsoBackendKind.Rcopy,
			candidates: [natives.IsoBackendKind.Rcopy],
			fellBack: false,
			reason: undefined,
		});
		setWorktreesDir(tempDir.join("worktrees"));

		const repo = tempDir.join("repo-fail");
		await initCommittedGitRepo(repo);
		const session = makeToolSession(repo);

		let observedWorktreeDir = "";
		vi.spyOn(structuredSubagent, "runStructuredSubagent").mockImplementation(
			async (request: StructuredSubagentRequest) => {
				observedWorktreeDir = request.session.cwd;
				throw new Error("subagent crashed");
			},
		);

		const failed = await spawnIsolatedTask({ prompt: "boom", worktree: true, keepWorktree: true }, session);
		expect(failed.ok).toBe(false);
		expect(failed.error).toBe("subagent crashed");
		expect(failed.worktreePath).toBeUndefined();
		expect(observedWorktreeDir.length).toBeGreaterThan(0);
		await expect(fs.stat(observedWorktreeDir)).rejects.toThrow();
	}, 60_000);

	it("evaluates judgePrompt via judgment-bridge and enforces strict schema status", async () => {
		const repo = tempDir.join("judge-repo");
		await fs.mkdir(repo, { recursive: true });
		const session = makeToolSession(repo);

		vi.spyOn(structuredSubagent, "runStructuredSubagent").mockResolvedValue(
			makeSubagentResult({
				output: '{"summary":"all checks green"}',
				structuredOutput: {
					source: "caller",
					mode: "strict",
					status: "valid",
					data: { summary: "all checks green" },
				},
			}),
		);
		const judgeSpy = vi.spyOn(judgmentBridge, "runEvalJudgment").mockResolvedValue({
			answers: { verdict: { type: "bool", bool: 0.91 } },
			model: "mock/judge",
		});

		const judged = await spawnIsolatedTask(
			{
				prompt: "verify fix",
				readOnly: true,
				schema: { type: "object", properties: { summary: { type: "string" } } },
				schemaMode: "strict",
				judgePrompt: "Did the verification pass cleanly?",
			},
			session,
		);

		expect(judged.ok).toBe(true);
		expect(judged.structured).toEqual({ summary: "all checks green" });
		expect(judged.judgment).toEqual({
			pass: true,
			verdict: "pass",
			reason: "mock/judge (p=0.910)",
		});
		expect(judged.tokensUsed).toBe(42);
		expect(judged.costUsd).toBe(0.003);
		expect(judgeSpy).toHaveBeenCalledTimes(1);

		vi.spyOn(structuredSubagent, "runStructuredSubagent").mockResolvedValue(
			makeSubagentResult({
				exitCode: 0,
				output: "not json",
				structuredOutput: {
					source: "caller",
					mode: "strict",
					status: "invalid",
					error: "schema mismatch",
				},
			}),
		);

		const invalidStrict = await spawnIsolatedTask(
			{
				prompt: "invalid output",
				schema: { type: "object" },
				schemaMode: "strict",
			},
			session,
		);
		expect(invalidStrict.ok).toBe(false);
		expect(invalidStrict.error).toBe("schema mismatch");
	});

	it("wires pi.spawnIsolatedTask through ExtensionAPI and ExtensionRunner", async () => {
		const dir = tempDir.join("ext");
		await fs.mkdir(dir, { recursive: true });

		const spawnSpy = vi
			.spyOn(structuredSubagent, "runStructuredSubagent")
			.mockResolvedValue(makeSubagentResult({ output: "extension-task-ok" }));

		const runtime = new ExtensionRuntime();
		let apiRef: ExtensionAPI | undefined;
		const ext = await loadExtensionFromFactory(
			pi => {
				apiRef = pi;
			},
			dir,
			new EventBus(),
			runtime,
		);
		const authStorage = createInMemoryAuthStorage();
		const runner = new ExtensionRunner(
			[ext],
			runtime,
			dir,
			SessionManager.inMemory(dir),
			new ModelRegistry(authStorage, "/nonexistent/models.yml"),
			undefined,
			Settings.isolated(),
			undefined,
			undefined,
			undefined,
			undefined,
			makeToolSession(dir),
		);
		runner.initialize(noopExtensionActions(), noopContextActions());

		const result = await apiRef!.spawnIsolatedTask({ prompt: "check repo", readOnly: true });
		expect(result.ok).toBe(true);
		expect(result.outputText).toBe("extension-task-ok");
		expect(spawnSpy).toHaveBeenCalledWith(expect.objectContaining({ readOnly: true }));
	});
});
