import * as path from "node:path";
import { Snowflake } from "@oh-my-pi/pi-utils";
import { Settings } from "../config/settings";
import * as judgmentBridge from "../eval/judgment-bridge";
import type { ToolSession } from "../tools";
import * as structuredSubagent from "./structured-subagent";
import type { StructuredSubagentRequest } from "./structured-subagent";
import * as worktree from "./worktree";
import type { IsolationHandle, WorktreeBaseline } from "./worktree";

export interface SpawnIsolatedTaskOptions {
	readonly prompt: string;
	readonly description?: string;
	readonly agent?: string;
	readonly cwd?: string;
	readonly freshContext?: boolean;
	readonly worktree?: boolean;
	readonly keepWorktree?: boolean;
	readonly readOnly?: boolean;
	readonly schema?: Record<string, unknown>;
	readonly schemaMode?: "strict" | "best-effort";
	readonly judgePrompt?: string;
	readonly timeoutMs?: number;
	readonly signal?: AbortSignal;
}

export interface SpawnIsolatedTaskJudgment {
	readonly pass: boolean;
	readonly verdict: string;
	readonly reason?: string;
}

export interface SpawnIsolatedTaskResult {
	readonly ok: boolean;
	readonly outputText: string;
	readonly structured?: unknown;
	readonly judgment?: SpawnIsolatedTaskJudgment;
	readonly worktreePath?: string;
	readonly patch?: string;
	readonly error?: string;
	readonly tokensUsed?: number;
	readonly costUsd?: number;
	readonly durationMs: number;
}

function createFallbackToolSession(cwd: string): ToolSession {
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated(),
	};
}

function summarizeBranchContext(session: ToolSession): string | undefined {
	const entries = session.sessionManager?.getBranch?.();
	if (!entries?.length) return undefined;
	const lines: string[] = [];
	for (const entry of entries.slice(-10)) {
		if (entry.type !== "message") continue;
		const msg = entry.message;
		if (msg.role !== "user" && msg.role !== "assistant") continue;
		const text =
			typeof msg.content === "string"
				? msg.content
				: msg.content
						.filter((part): part is { type: "text"; text: string } => part.type === "text")
						.map(part => part.text)
						.join("\n");
		if (text.trim()) {
			lines.push(`[${msg.role}] ${text.trim()}`);
		}
	}
	return lines.length > 0 ? lines.join("\n\n") : undefined;
}

export async function spawnIsolatedTask(
	options: SpawnIsolatedTaskOptions,
	toolSession?: ToolSession,
): Promise<SpawnIsolatedTaskResult> {
	const startedAt = Date.now();
	const baseSession = toolSession ?? createFallbackToolSession(options.cwd ?? process.cwd());
	const baseCwd = options.cwd ? path.resolve(options.cwd) : baseSession.cwd;
	const timeoutSignal =
		options.timeoutMs !== undefined && options.timeoutMs > 0 ? AbortSignal.timeout(options.timeoutMs) : undefined;
	const signal =
		options.signal && timeoutSignal
			? AbortSignal.any([options.signal, timeoutSignal])
			: (options.signal ?? timeoutSignal);

	let handle: IsolationHandle | undefined;
	let baseline: WorktreeBaseline | undefined;
	let worktreePath: string | undefined;
	let patch: string | undefined;
	let subagentSettled = false;

	try {
		if (options.worktree === true) {
			const repoRoot = await worktree.getRepoRoot(baseCwd);
			const isolationId = `iso-${Snowflake.next()}`;
			handle = await worktree.ensureIsolation(baseCwd, isolationId);
			baseline = await worktree.captureIsolationBaseline(handle.mergedDir, repoRoot);
			if (options.keepWorktree === true) {
				worktreePath = handle.mergedDir;
			}
		}

		const executionCwd = handle ? handle.mergedDir : baseCwd;
		const effectiveSession: ToolSession =
			executionCwd === baseSession.cwd && !handle
				? baseSession
				: {
						...baseSession,
						cwd: executionCwd,
					};

		const freshContext = options.freshContext !== false;
		const context = freshContext ? undefined : summarizeBranchContext(baseSession);

		const request: StructuredSubagentRequest = {
			session: effectiveSession,
			invocationKind: "task",
			assignment: options.prompt,
			...(context !== undefined ? { context } : {}),
			...(options.agent !== undefined ? { agent: options.agent } : {}),
			...(options.description !== undefined ? { identity: { label: options.description } } : {}),
			...(options.readOnly === true ? { readOnly: true } : {}),
			...(options.schema !== undefined
				? {
						outputSchema: options.schema,
						schemaMode: options.schemaMode === "strict" ? "strict" : "permissive",
					}
				: {}),
			isolation: { requested: false },
			...(options.timeoutMs !== undefined ? { maxRuntimeMs: options.timeoutMs } : {}),
			...(signal !== undefined ? { signal } : {}),
		};

		const subagentResult = await structuredSubagent.runStructuredSubagent(request);
		subagentSettled = true;

		if (handle && baseline) {
			const delta = await worktree.captureDeltaPatch(handle.mergedDir, baseline);
			patch = delta.rootPatch;
		}

		const outputText = subagentResult.result.output;
		const structured = subagentResult.result.structuredOutput?.data;
		const schemaValid =
			options.schema === undefined ||
			options.schemaMode !== "strict" ||
			subagentResult.result.structuredOutput?.status === "valid";
		let ok =
			subagentResult.result.exitCode === 0 &&
			!subagentResult.result.error &&
			!subagentResult.result.aborted &&
			schemaValid;
		let error =
			subagentResult.result.error ??
			(subagentResult.result.aborted ? (subagentResult.result.abortReason ?? "Task aborted") : undefined) ??
			(!schemaValid ? subagentResult.result.structuredOutput?.error : undefined);

		let judgment: SpawnIsolatedTaskJudgment | undefined;
		if (options.judgePrompt && !signal?.aborted) {
			try {
				const judgeState = {
					outputText: outputText || "(empty)",
					...(structured !== undefined ? { structured } : {}),
					...(patch !== undefined ? { patch } : {}),
				};
				const judgmentResult = await judgmentBridge.runEvalJudgment(
					{
						state: judgeState,
						questions: {
							verdict: {
								type: "bool",
								instructions: options.judgePrompt,
								criteria: { true: "pass", false: "fail" },
							},
						},
					},
					{ session: effectiveSession, signal },
				);
				const answer = judgmentResult.answers.verdict;
				if (answer?.type === "bool") {
					const pass = answer.bool >= 0.5;
					judgment = {
						pass,
						verdict: pass ? "pass" : "fail",
						reason: `${judgmentResult.model} (p=${answer.bool.toFixed(3)})`,
					};
				} else {
					judgment = {
						pass: false,
						verdict: "invalid",
						reason: `Unexpected judgment answer type from ${judgmentResult.model}`,
					};
				}
			} catch (judgeError) {
				const message = judgeError instanceof Error ? judgeError.message : String(judgeError);
				judgment = {
					pass: false,
					verdict: "error",
					reason: message,
				};
				ok = false;
				error = error ?? message;
			}
		}

		return {
			ok,
			outputText,
			...(structured !== undefined ? { structured } : {}),
			...(judgment !== undefined ? { judgment } : {}),
			...(worktreePath !== undefined ? { worktreePath } : {}),
			...(patch !== undefined ? { patch } : {}),
			...(error !== undefined ? { error } : {}),
			tokensUsed: subagentResult.result.tokens,
			...(subagentResult.result.usage?.cost?.total !== undefined
				? { costUsd: subagentResult.result.usage.cost.total }
				: {}),
			durationMs: Date.now() - startedAt,
		};
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return {
			ok: false,
			outputText: "",
			...(worktreePath !== undefined ? { worktreePath } : {}),
			...(patch !== undefined ? { patch } : {}),
			error: message,
			durationMs: Date.now() - startedAt,
		};
	} finally {
		if (handle && (options.keepWorktree !== true || !subagentSettled)) {
			if (!subagentSettled) worktreePath = undefined;
			await worktree.cleanupIsolation(handle).catch(() => undefined);
		}
	}
}
