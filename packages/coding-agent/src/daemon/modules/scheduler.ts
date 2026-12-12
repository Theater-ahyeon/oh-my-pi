/**
 * `scheduler` daemon module: runs `~/.omp/automations/*.json` on cron/interval/once
 * schedules, holds a persistent keep-alive unit lease while enabled jobs exist,
 * acquires `PowerAssertion` sleep prevention per-run when `preventSleep: true`,
 * enforces `"review"` / `"auto"` / `"turbo"` approval gates, and bounds cost and
 * consecutive failures with circuit breakers.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	errorMessage,
	getAgentDir,
	isCompiledBinary,
	isEnoent,
	isRecord,
	logger,
	pathIsWithin,
	workerHostEntry,
} from "@oh-my-pi/pi-utils";
import { Settings } from "../../config/settings";
import * as powerAssertionBackend from "../../session/power-assertion-backend";
import type { PowerAssertionHandle } from "../../session/power-assertion-backend";
import { resolveExecutablePath, workerEnvFromParent } from "../../subprocess/worker-client";
import type { DaemonModule, ManagedChild, ModuleContext, ModuleOpen, ModuleUnit } from "../module";
import {
	SCHEDULER_KIND,
	SCHEDULER_UNIT_KEY,
	SCHEDULER_VERSION,
	type SchedulerHistoryResult,
	type SchedulerJobSnapshot,
	type SchedulerListResult,
	type SchedulerLoadError,
	type SchedulerResetCircuitResult,
	type SchedulerTriggerResult,
	type UnitPolicy,
} from "../protocol";
import { allowTurboAutomations } from "../settings";
import {
	type AutomationJobConfig,
	type AutomationJobRuntimeState,
	type AutomationRunRecord,
	DEFAULT_AUTOMATION_TIMEOUT_MS,
	reconcileJobState,
	type SchedulerAction,
	type SchedulerDispatch,
	stepJobState,
	validateAutomationJobConfig,
} from "./scheduler-model";

const POLICY: UnitPolicy = { hold: "persist", idleMs: 0, onIdle: "stop", restart: "no", survive: "none" };
/** Upper bound on a single setTimeout delay to stay below 32-bit signed int overflow. */
const MAX_TIMER_MS = 2_147_483_647;
const MAX_HISTORY_RECORDS = 500;
const MAX_STDOUT_BYTES = 2 * 1024 * 1024;
const MAX_STDERR_BYTES = 16 * 1024;
const KILL_ESCALATION_MS = 2_000;

interface JobEntry {
	config: AutomationJobConfig;
	state: AutomationJobRuntimeState;
	deletedWhileRunning?: boolean;
}

interface PersistedSchedulerState {
	version: 1;
	jobs: Record<string, AutomationJobRuntimeState>;
}

interface PersistedSchedulerHistory {
	version: 1;
	records: AutomationRunRecord[];
}

export interface SchedulerSpawnParams {
	readonly job: AutomationJobConfig;
	readonly cliApprovalMode: "write" | "yolo";
	readonly remainingBudgetUsd?: number;
	readonly signal: AbortSignal;
	readonly context?: ModuleContext;
	readonly onPid?: (pid: number | undefined) => void;
}

export interface SchedulerSpawnResult {
	readonly ok: boolean;
	readonly timedOut?: boolean;
	readonly exitCode?: number;
	readonly costUsd: number;
	readonly error?: string;
}

export interface SchedulerControllerOptions {
	readonly automationsDir?: string;
	readonly stateDir?: string;
	readonly agentDir?: string;
	readonly now?: () => number;
	readonly allowTurbo?: () => Promise<boolean> | boolean;
	readonly spawnRun?: (params: SchedulerSpawnParams) => Promise<SchedulerSpawnResult>;
}

/**
 * Resolve the `~/.omp/automations` directory while honoring `OMP_AUTOMATIONS_DIR`,
 * `OMP_CODING_AGENT_DIR`, and `getAgentDir()` overrides so tests stay isolated.
 */
export function resolveAutomationsDir(overrideDir?: string): string {
	if (overrideDir) return path.resolve(overrideDir);
	const envAutomations = process.env.OMP_AUTOMATIONS_DIR?.trim();
	if (envAutomations) return path.resolve(envAutomations);
	const envAgent = process.env.OMP_CODING_AGENT_DIR?.trim();
	const agentDir = envAgent ? path.resolve(envAgent) : getAgentDir();
	return path.basename(agentDir) === "agent"
		? path.join(path.dirname(agentDir), "automations")
		: path.join(agentDir, "automations");
}

function runtimeExecArgvForRespawn(execArgv: readonly string[]): string[] {
	const flags: string[] = [];
	for (let i = 0; i < execArgv.length; i++) {
		const flag = execArgv[i]!;
		if (flag === "--cwd") i++;
		else if (!flag.startsWith("--cwd=")) flags.push(flag);
	}
	return flags;
}

/**
 * Parse USD cost from `--mode json` NDJSON output (`message_end` / `agent_end` /
 * top-level cost fields).
 */
export function extractCostUsdFromJsonOutput(stdoutText: string): number {
	let messageEndCost = 0;
	let sawMessageEndCost = false;
	let fallbackCost = 0;
	for (const rawLine of stdoutText.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line.startsWith("{")) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			continue;
		}
		if (!isRecord(parsed)) continue;
		if (parsed.type === "message_end" && isRecord(parsed.message) && parsed.message.role === "assistant") {
			const usage = parsed.message.usage;
			if (isRecord(usage) && isRecord(usage.cost) && typeof usage.cost.total === "number") {
				if (Number.isFinite(usage.cost.total) && usage.cost.total > 0) {
					messageEndCost += usage.cost.total;
					sawMessageEndCost = true;
				}
			}
			continue;
		}
		if (parsed.type === "agent_end" && Array.isArray(parsed.messages)) {
			let agentTotal = 0;
			for (const msg of parsed.messages) {
				if (
					isRecord(msg) &&
					msg.role === "assistant" &&
					isRecord(msg.usage) &&
					isRecord(msg.usage.cost) &&
					typeof msg.usage.cost.total === "number" &&
					Number.isFinite(msg.usage.cost.total) &&
					msg.usage.cost.total > 0
				) {
					agentTotal += msg.usage.cost.total;
				}
			}
			if (agentTotal > 0) fallbackCost = Math.max(fallbackCost, agentTotal);
			continue;
		}
		const directCost =
			typeof parsed.costUsd === "number"
				? parsed.costUsd
				: typeof parsed.totalCostUsd === "number"
					? parsed.totalCostUsd
					: undefined;
		if (directCost !== undefined && Number.isFinite(directCost) && directCost > 0) {
			fallbackCost += directCost;
		}
	}
	return sawMessageEndCost ? messageEndCost : fallbackCost;
}

/**
 * Verify that `workflowPath` resolves strictly inside `cwd` and matches a valid
 * SHA-256 entry in `${agentDir}/trusted-scripts.json`. Fails closed otherwise.
 */
export async function verifyTrustedWorkflowPath(
	cwd: string,
	workflowPath: string,
	agentDir: string = getAgentDir(),
): Promise<string> {
	const cwdReal = await fs.realpath(cwd);
	const resolved = path.resolve(cwdReal, workflowPath);
	const targetReal = await fs.realpath(resolved);
	if (!pathIsWithin(cwdReal, targetReal)) {
		throw new Error(`Workflow path "${workflowPath}" escapes automation cwd "${cwd}"`);
	}

	const trustStorePath = path.join(agentDir, "trusted-scripts.json");
	let rawTrust: unknown;
	try {
		rawTrust = await Bun.file(trustStorePath).json();
	} catch (error) {
		if (isEnoent(error)) {
			throw new Error(`Workflow script "${workflowPath}" is not trusted (no trust store at ${trustStorePath})`);
		}
		throw error;
	}
	if (!isRecord(rawTrust) || !isRecord(rawTrust.entries)) {
		throw new Error(`Workflow script "${workflowPath}" is not trusted (invalid trust store)`);
	}

	const bytes = await Bun.file(targetReal).arrayBuffer();
	const actualSha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

	for (const entry of Object.values(rawTrust.entries)) {
		if (!isRecord(entry)) continue;
		if (
			typeof entry.repoRoot !== "string" ||
			typeof entry.relativePath !== "string" ||
			typeof entry.sha256 !== "string"
		) {
			continue;
		}
		let entryRootReal: string;
		try {
			entryRootReal = await fs.realpath(entry.repoRoot);
		} catch {
			continue;
		}
		const candidate = path.resolve(entryRootReal, entry.relativePath);
		let candidateReal: string;
		try {
			candidateReal = await fs.realpath(candidate);
		} catch {
			continue;
		}
		if (candidateReal === targetReal && pathIsWithin(entryRootReal, targetReal) && entry.sha256 === actualSha256) {
			return targetReal;
		}
	}

	throw new Error(`Workflow script "${workflowPath}" is not trusted or its SHA-256 hash has changed`);
}

function appendCapped(chunks: Uint8Array[], totalBytes: { value: number }, chunk: Uint8Array, limit: number): void {
	if (chunk.byteLength === 0 || totalBytes.value >= limit) return;
	const remaining = limit - totalBytes.value;
	const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
	chunks.push(slice);
	totalBytes.value += slice.byteLength;
}

function decodeChunks(chunks: readonly Uint8Array[]): string {
	if (chunks.length === 0) return "";
	let total = 0;
	for (const chunk of chunks) total += chunk.byteLength;
	const merged = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		merged.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return new TextDecoder().decode(merged);
}

async function readAllPipe(
	stream: ReadableStream<Uint8Array> | number | undefined,
	chunks: Uint8Array[],
	totalBytes: { value: number },
	limit: number,
): Promise<void> {
	if (!stream || typeof stream === "number") return;
	const reader = stream.getReader();
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (value) appendCapped(chunks, totalBytes, value, limit);
		}
	} finally {
		reader.releaseLock();
	}
}

export interface AutomationSpawnSpec {
	readonly application: string;
	readonly args: string[];
	readonly env: Record<string, string>;
}

export function buildAutomationSpawnSpec(options: {
	job: AutomationJobConfig;
	cliApprovalMode: "write" | "yolo";
	remainingBudgetUsd?: number;
	trustedWorkflowPath?: string;
	agentDir?: string;
}): AutomationSpawnSpec {
	const { job, cliApprovalMode, remainingBudgetUsd, trustedWorkflowPath, agentDir } = options;
	const executable = resolveExecutablePath();
	let application: string;
	let args: string[];
	if (job.prompt) {
		const cliArgs = [
			"--mode",
			"json",
			"--no-session",
			"--approval-mode",
			cliApprovalMode,
			...(remainingBudgetUsd !== undefined ? ["--max-cost", String(remainingBudgetUsd)] : []),
			job.prompt,
		];
		if (isCompiledBinary()) {
			application = executable;
			args = cliArgs;
		} else {
			const hostEntry = workerHostEntry() ?? path.resolve(import.meta.dir, "..", "..", "cli.ts");
			application = executable;
			args = [...runtimeExecArgvForRespawn(process.execArgv), hostEntry, ...cliArgs];
		}
	} else if (trustedWorkflowPath) {
		const workflowCliArgs = ["automations", "exec-workflow", trustedWorkflowPath];
		if (isCompiledBinary()) {
			application = executable;
			args = workflowCliArgs;
		} else {
			const hostEntry = workerHostEntry() ?? path.resolve(import.meta.dir, "..", "..", "cli.ts");
			application = executable;
			args = [...runtimeExecArgvForRespawn(process.execArgv), hostEntry, ...workflowCliArgs];
		}
	} else {
		throw new Error(`Automation "${job.id}" has neither prompt nor workflowPath`);
	}

	const env = workerEnvFromParent();
	const resolvedAgentDir = agentDir ?? process.env.OMP_CODING_AGENT_DIR?.trim() ?? getAgentDir();
	if (resolvedAgentDir) {
		env.OMP_CODING_AGENT_DIR = resolvedAgentDir;
		env.PI_CODING_AGENT_DIR = resolvedAgentDir;
	}
	return { application, args, env };
}

async function defaultSpawnRun(params: SchedulerSpawnParams, agentDir?: string): Promise<SchedulerSpawnResult> {
	const { job, cliApprovalMode, remainingBudgetUsd, signal, context, onPid } = params;
	const stat = await fs.stat(job.cwd);
	if (!stat.isDirectory()) {
		throw new Error(`Automation cwd is not a directory: ${job.cwd}`);
	}

	let trustedWorkflowPath: string | undefined;
	if (job.workflowPath) {
		trustedWorkflowPath = await verifyTrustedWorkflowPath(job.cwd, job.workflowPath, agentDir);
	}

	const { application, args, env } = buildAutomationSpawnSpec({
		job,
		cliApprovalMode,
		remainingBudgetUsd,
		trustedWorkflowPath,
		agentDir,
	});

	const stdoutChunks: Uint8Array[] = [];
	const stderrChunks: Uint8Array[] = [];
	const stdoutBytes = { value: 0 };
	const stderrBytes = { value: 0 };

	let killTimer: NodeJS.Timeout | undefined;
	let exitCode: number | undefined;

	if (context?.spawn) {
		const child: ManagedChild = context.spawn({ application, args, env, cwd: job.cwd });
		onPid?.(child.pid);
		child.closeInput();
		child.onStdout(chunk => appendCapped(stdoutChunks, stdoutBytes, chunk, MAX_STDOUT_BYTES));
		child.onStderr(chunk => appendCapped(stderrChunks, stderrBytes, chunk, MAX_STDERR_BYTES));
		const onAbort = (): void => {
			try {
				child.kill("SIGTERM");
			} catch {
				// Already exited.
			}
			killTimer = setTimeout(() => {
				try {
					child.kill("SIGKILL");
				} catch {
					// Already exited.
				}
			}, KILL_ESCALATION_MS);
			killTimer.unref();
		};
		if (signal.aborted) onAbort();
		else signal.addEventListener("abort", onAbort, { once: true });
		try {
			const exit = await child.exited;
			exitCode = exit.exitCode;
		} finally {
			signal.removeEventListener("abort", onAbort);
			clearTimeout(killTimer);
			onPid?.(undefined);
		}
	} else {
		const proc = Bun.spawn([application, ...args], {
			cwd: job.cwd,
			env,
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			windowsHide: true,
		});
		onPid?.(proc.pid);
		const onAbort = (): void => {
			try {
				proc.kill("SIGTERM");
			} catch {
				// Already exited.
			}
			killTimer = setTimeout(() => {
				try {
					proc.kill("SIGKILL");
				} catch {
					// Already exited.
				}
			}, KILL_ESCALATION_MS);
			killTimer.unref();
		};
		if (signal.aborted) onAbort();
		else signal.addEventListener("abort", onAbort, { once: true });
		try {
			const [code] = await Promise.all([
				proc.exited,
				readAllPipe(proc.stdout, stdoutChunks, stdoutBytes, MAX_STDOUT_BYTES),
				readAllPipe(proc.stderr, stderrChunks, stderrBytes, MAX_STDERR_BYTES),
			]);
			exitCode = code;
		} finally {
			signal.removeEventListener("abort", onAbort);
			clearTimeout(killTimer);
			onPid?.(undefined);
		}
	}

	const stdoutText = decodeChunks(stdoutChunks);
	const stderrText = decodeChunks(stderrChunks).trim();
	const costUsd = extractCostUsdFromJsonOutput(stdoutText);
	const ok = !signal.aborted && exitCode === 0;
	const error = ok
		? undefined
		: signal.aborted
			? "Aborted"
			: stderrText || `Process exited with code ${exitCode ?? "unknown"}`;
	return { ok, exitCode, costUsd, error };
}

async function defaultAllowTurbo(agentDir?: string): Promise<boolean> {
	try {
		const current = Settings.current ? await Settings.current : undefined;
		if (current) return allowTurboAutomations(current);
		const settings = await Settings.loadReadOnly({ agentDir: agentDir ?? getAgentDir() });
		return allowTurboAutomations(settings);
	} catch (error) {
		logger.warn("Failed to read automations.allowTurbo setting; failing closed", { error: errorMessage(error) });
		return false;
	}
}

class SchedulerUnit implements ModuleUnit {
	readonly label = "automation scheduler";
	readonly ready = Promise.resolve();
	readonly exited: Promise<{ exitCode?: number; reason?: string }>;
	readonly #exit = Promise.withResolvers<{ exitCode?: number; reason?: string }>();
	readonly #controller: SchedulerController;

	constructor(controller: SchedulerController) {
		this.#controller = controller;
		this.exited = this.#exit.promise;
	}

	pids(): number[] {
		return this.#controller.activePids();
	}

	busy(): boolean {
		return this.#controller.hasActiveRuns();
	}

	attach(tunnel: { close(): void }): void {
		tunnel.close();
	}

	async stop(reason: string): Promise<void> {
		this.#exit.resolve({ reason });
	}
}

export class SchedulerController {
	readonly #options: SchedulerControllerOptions;
	readonly #now: () => number;
	readonly #jobs = new Map<string, JobEntry>();
	readonly #timers = new Map<string, NodeJS.Timeout>();
	readonly #runningRuns = new Map<string, Promise<void>>();
	readonly #activeAssertions = new Map<string, PowerAssertionHandle>();
	readonly #activePids = new Map<string, number>();
	readonly #livenessListeners = new Set<(keepAlive: boolean) => void>();
	#history: AutomationRunRecord[] = [];
	#loadErrors: SchedulerLoadError[] = [];
	#context: ModuleContext | undefined;
	#unitId: string | undefined;
	#shutdownController = new AbortController();
	#disposed = false;
	#lastKeepAlive = false;

	constructor(options: SchedulerControllerOptions = {}) {
		this.#options = options;
		this.#now = options.now ?? (() => Date.now());
	}

	get automationsDir(): string {
		return resolveAutomationsDir(this.#options.automationsDir);
	}

	#stateDir(): string | undefined {
		return this.#options.stateDir ?? this.#context?.stateDir;
	}

	#statePath(): string | undefined {
		const dir = this.#stateDir();
		return dir ? path.join(dir, "state.json") : undefined;
	}

	#historyPath(): string | undefined {
		const dir = this.#stateDir();
		return dir ? path.join(dir, "history.json") : undefined;
	}

	async #isTurboAllowed(): Promise<boolean> {
		if (this.#options.allowTurbo) return Boolean(await this.#options.allowTurbo());
		return defaultAllowTurbo(this.#options.agentDir);
	}

	async #spawnRun(params: SchedulerSpawnParams): Promise<SchedulerSpawnResult> {
		if (this.#options.spawnRun) return this.#options.spawnRun(params);
		return defaultSpawnRun(params, this.#options.agentDir);
	}

	hasEnabledJobs(): boolean {
		for (const entry of this.#jobs.values()) {
			if (!entry.deletedWhileRunning && entry.config.enabled) return true;
		}
		return this.#runningRuns.size > 0;
	}

	hasActiveRuns(): boolean {
		return this.#runningRuns.size > 0;
	}

	activePids(): number[] {
		return [...this.#activePids.values()];
	}

	activeAssertionCount(): number {
		return this.#activeAssertions.size;
	}

	onLivenessChange(listener: (keepAlive: boolean) => void): () => void {
		this.#livenessListeners.add(listener);
		return () => {
			this.#livenessListeners.delete(listener);
		};
	}

	#notifyLiveness(): void {
		const keepAlive = this.hasEnabledJobs();
		if (keepAlive === this.#lastKeepAlive) return;
		this.#lastKeepAlive = keepAlive;
		for (const listener of this.#livenessListeners) {
			try {
				listener(keepAlive);
			} catch (error) {
				logger.warn("Scheduler liveness listener failed", { error: errorMessage(error) });
			}
		}
	}

	async init(context?: ModuleContext): Promise<void> {
		this.#context = context;
		this.#disposed = false;
		if (this.#shutdownController.signal.aborted) {
			this.#shutdownController = new AbortController();
		}
		await this.#loadHistory();
		await this.reload();
	}

	openUnit(request: ModuleOpen): ModuleUnit {
		this.#unitId = request.unitId;
		return new SchedulerUnit(this);
	}

	async reload(): Promise<SchedulerListResult> {
		const persisted = await this.#loadPersistedState();
		const dir = this.automationsDir;
		const loaded = new Map<string, AutomationJobConfig>();
		const errors: SchedulerLoadError[] = [];

		let fileNames: string[] = [];
		try {
			fileNames = (await fs.readdir(dir)).filter(name => name.endsWith(".json")).sort();
		} catch (error) {
			if (!isEnoent(error)) {
				errors.push({ file: dir, error: errorMessage(error) });
				logger.warn("Failed to read automations directory", { dir, error: errorMessage(error) });
			}
		}

		for (const fileName of fileNames) {
			const filePath = path.join(dir, fileName);
			try {
				const raw: unknown = await Bun.file(filePath).json();
				const config = validateAutomationJobConfig(raw);
				if (loaded.has(config.id)) {
					throw new Error(`Duplicate automation id "${config.id}" in ${fileName}`);
				}
				loaded.set(config.id, config);
			} catch (error) {
				const message = errorMessage(error);
				errors.push({ file: fileName, error: message });
				logger.warn("Invalid automation file", { file: filePath, error: message });
			}
		}

		this.#loadErrors = errors;
		const nowMs = this.#now();
		const allowTurbo = await this.#isTurboAllowed();
		const pendingDispatches: { entry: JobEntry; dispatch: SchedulerDispatch }[] = [];

		for (const [id, timer] of this.#timers) {
			if (!loaded.has(id)) {
				clearTimeout(timer);
				this.#timers.delete(id);
			}
		}

		for (const [id, existing] of this.#jobs) {
			if (!loaded.has(id)) {
				if (this.#runningRuns.has(id)) {
					existing.deletedWhileRunning = true;
				} else {
					this.#jobs.delete(id);
				}
			}
		}

		for (const [id, config] of loaded) {
			const existing = this.#jobs.get(id);
			if (existing && this.#runningRuns.has(id)) {
				existing.config = config;
				existing.deletedWhileRunning = false;
				continue;
			}
			const baseState = existing?.state ?? persisted[id];
			let nextState = reconcileJobState(config, baseState, nowMs, existing?.config);
			const wakeResult = stepJobState(config, nextState, { type: "wake", nowMs }, { allowTurbo });
			nextState = wakeResult.state;
			const entry: JobEntry = { config, state: nextState };
			this.#jobs.set(id, entry);
			if (wakeResult.dispatch) {
				pendingDispatches.push({ entry, dispatch: wakeResult.dispatch });
			}
		}

		await this.#persistState();
		this.#notifyLiveness();
		for (const id of this.#jobs.keys()) this.#armTimer(id);
		for (const { entry, dispatch } of pendingDispatches) {
			void this.#executeDispatch(entry, dispatch);
		}
		return this.list();
	}

	list(): SchedulerListResult {
		const jobs: SchedulerJobSnapshot[] = [];
		let enabledCount = 0;
		for (const entry of [...this.#jobs.values()].sort((a, b) => a.config.id.localeCompare(b.config.id))) {
			if (entry.config.enabled) enabledCount++;
			jobs.push(this.#snapshot(entry));
		}
		return {
			automationsDir: this.automationsDir,
			activeAssertionCount: this.activeAssertionCount(),
			enabledCount,
			jobs,
			errors: [...this.#loadErrors],
		};
	}

	history(id?: string, limit = 50): SchedulerHistoryResult {
		const boundedLimit = Math.max(1, Math.min(MAX_HISTORY_RECORDS, Math.floor(limit)));
		const filtered = id ? this.#history.filter(record => record.jobId === id) : this.#history;
		return { records: filtered.slice(-boundedLimit).reverse() };
	}

	async triggerNow(id: string, awaitCompletion = false): Promise<SchedulerTriggerResult> {
		return this.#dispatchOperatorAction(id, { type: "triggerNow", nowMs: this.#now() }, awaitCompletion);
	}

	async approvePending(id: string, awaitCompletion = false): Promise<SchedulerTriggerResult> {
		return this.#dispatchOperatorAction(id, { type: "approve", nowMs: this.#now() }, awaitCompletion);
	}

	async resetCircuit(id: string): Promise<SchedulerResetCircuitResult> {
		const entry = this.#requireJob(id);
		const result = stepJobState(entry.config, entry.state, { type: "resetCircuit", nowMs: this.#now() });
		entry.state = result.state;
		await this.#persistState();
		this.#armTimer(id);
		return { job: this.#snapshot(entry) };
	}

	async #dispatchOperatorAction(
		id: string,
		action: Extract<SchedulerAction, { type: "triggerNow" | "approve" }>,
		awaitCompletion: boolean,
	): Promise<SchedulerTriggerResult> {
		const entry = this.#requireJob(id);
		const allowTurbo = await this.#isTurboAllowed();
		const transition = stepJobState(entry.config, entry.state, action, { allowTurbo });
		entry.state = transition.state;
		await this.#persistState();

		if (!transition.dispatch) {
			return {
				ok: false,
				dispatched: false,
				reason: transition.rejectedReason,
				job: this.#snapshot(entry),
			};
		}

		const runPromise = this.#executeDispatch(entry, transition.dispatch);
		if (!awaitCompletion) {
			return {
				ok: true,
				dispatched: true,
				job: this.#snapshot(entry),
			};
		}
		const record = await runPromise;
		return {
			ok: record?.ok ?? false,
			dispatched: true,
			job: this.#snapshot(entry),
			record,
		};
	}

	async #onTimerFire(id: string): Promise<void> {
		if (this.#disposed) return;
		const entry = this.#jobs.get(id);
		if (!entry) return;
		const nowMs = this.#now();
		if (entry.state.nextRunAtMs !== undefined && nowMs < entry.state.nextRunAtMs) {
			this.#armTimer(id);
			return;
		}
		const allowTurbo = await this.#isTurboAllowed();
		const transition = stepJobState(entry.config, entry.state, { type: "tick", nowMs }, { allowTurbo });
		entry.state = transition.state;
		await this.#persistState();
		if (transition.dispatch) {
			void this.#executeDispatch(entry, transition.dispatch);
		} else {
			this.#armTimer(id);
		}
	}

	#armTimer(id: string): void {
		const existingTimer = this.#timers.get(id);
		if (existingTimer) {
			clearTimeout(existingTimer);
			this.#timers.delete(id);
		}
		if (this.#disposed) return;
		const entry = this.#jobs.get(id);
		if (
			!entry ||
			entry.deletedWhileRunning ||
			!entry.config.enabled ||
			entry.state.running ||
			entry.state.circuitTripped ||
			entry.state.awaitingApproval ||
			entry.state.nextRunAtMs === undefined
		) {
			return;
		}
		const delayMs = Math.max(0, entry.state.nextRunAtMs - this.#now());
		const timeoutDelay = Math.min(delayMs, MAX_TIMER_MS);
		const timer = setTimeout(() => {
			this.#timers.delete(id);
			void this.#onTimerFire(id);
		}, timeoutDelay);
		timer.unref();
		this.#timers.set(id, timer);
	}

	#executeDispatch(entry: JobEntry, dispatch: SchedulerDispatch): Promise<AutomationRunRecord | undefined> {
		const job = entry.config;
		const startedAtMs = entry.state.lastRunAtMs ?? this.#now();
		const runId = crypto.randomUUID();

		let assertion: PowerAssertionHandle | undefined;
		if (dispatch.acquirePowerAssertion) {
			assertion = powerAssertionBackend.startPowerAssertion({
				reason: `omp automation: ${job.name}`,
				idle: true,
				system: true,
			});
			if (assertion) {
				this.#activeAssertions.set(job.id, assertion);
			}
		}

		const timeoutMs = job.timeoutMs ?? DEFAULT_AUTOMATION_TIMEOUT_MS;
		const timeoutSignal = AbortSignal.timeout(timeoutMs);
		const combinedSignal = AbortSignal.any([this.#shutdownController.signal, timeoutSignal]);
		const remainingBudgetUsd =
			job.maxCostUsd !== undefined ? Math.max(0, job.maxCostUsd - entry.state.totalCostUsd) : undefined;

		const runPromise = (async (): Promise<AutomationRunRecord | undefined> => {
			let spawnResult: SchedulerSpawnResult = { ok: false, costUsd: 0, error: "Run did not complete" };
			let timedOut = false;
			let abortedByShutdown = false;

			try {
				spawnResult = await this.#spawnRun({
					job,
					cliApprovalMode: dispatch.cliApprovalMode,
					remainingBudgetUsd,
					signal: combinedSignal,
					context: this.#context,
					onPid: pid => {
						if (pid === undefined) this.#activePids.delete(job.id);
						else this.#activePids.set(job.id, pid);
						if (this.#unitId) this.#context?.changed(this.#unitId);
					},
				});
				abortedByShutdown = this.#shutdownController.signal.aborted;
				timedOut = Boolean(spawnResult.timedOut) || (timeoutSignal.aborted && !abortedByShutdown);
			} catch (error) {
				abortedByShutdown = this.#shutdownController.signal.aborted;
				timedOut = timeoutSignal.aborted && !abortedByShutdown;
				spawnResult = {
					ok: false,
					timedOut,
					costUsd: 0,
					error: timedOut ? "Timed out" : errorMessage(error),
				};
			} finally {
				this.#activeAssertions.delete(job.id);
				try {
					assertion?.stop();
				} catch (error) {
					logger.warn("Failed to stop power assertion", { jobId: job.id, error: errorMessage(error) });
				}
				this.#activePids.delete(job.id);
				this.#runningRuns.delete(job.id);
				if (this.#unitId) this.#context?.changed(this.#unitId);
			}

			const finishedAtMs = this.#now();
			const action: SchedulerAction = abortedByShutdown
				? { type: "shutdown" }
				: timedOut
					? { type: "timeout", nowMs: finishedAtMs, costUsd: spawnResult.costUsd }
					: {
							type: "complete",
							nowMs: finishedAtMs,
							ok: spawnResult.ok,
							costUsd: spawnResult.costUsd,
							exitCode: spawnResult.exitCode,
							error: spawnResult.error,
						};

			entry.state = stepJobState(entry.config, entry.state, action).state;
			const record: AutomationRunRecord = {
				runId,
				jobId: job.id,
				trigger: dispatch.trigger,
				startedAtMs,
				finishedAtMs,
				ok: !abortedByShutdown && !timedOut && spawnResult.ok,
				timedOut,
				...(spawnResult.exitCode !== undefined ? { exitCode: spawnResult.exitCode } : {}),
				costUsd: Number.isFinite(spawnResult.costUsd) && spawnResult.costUsd > 0 ? spawnResult.costUsd : 0,
				...(abortedByShutdown
					? { error: "Aborted by daemon shutdown" }
					: spawnResult.error
						? { error: spawnResult.error }
						: {}),
			};
			this.#recordHistory(record);
			const deletedWhileRunning = entry.deletedWhileRunning === true;
			if (deletedWhileRunning) {
				this.#jobs.delete(job.id);
			}
			await Promise.all([this.#persistState(), this.#persistHistory()]);
			this.#notifyLiveness();
			if (!this.#disposed && !deletedWhileRunning && this.#jobs.has(job.id)) {
				this.#armTimer(job.id);
			}
			return record;
		})();

		const tracked = runPromise.then(
			() => undefined,
			() => undefined,
		);
		this.#runningRuns.set(job.id, tracked);
		if (this.#unitId) this.#context?.changed(this.#unitId);
		this.#notifyLiveness();
		return runPromise;
	}

	async dispose(): Promise<void> {
		this.#disposed = true;
		for (const timer of this.#timers.values()) clearTimeout(timer);
		this.#timers.clear();
		this.#shutdownController.abort();
		await Promise.allSettled(this.#runningRuns.values());
		for (const [jobId, assertion] of this.#activeAssertions) {
			try {
				assertion.stop();
			} catch (error) {
				logger.warn("Failed to stop lingering power assertion on dispose", { jobId, error: errorMessage(error) });
			}
		}
		this.#activeAssertions.clear();
		for (const entry of this.#jobs.values()) {
			entry.state = stepJobState(entry.config, entry.state, { type: "shutdown" }).state;
		}
		await Promise.all([this.#persistState(), this.#persistHistory()]);
		this.#notifyLiveness();
	}

	#requireJob(id: string): JobEntry {
		const entry = this.#jobs.get(id);
		if (!entry) throw new Error(`Unknown automation: ${id}`);
		return entry;
	}

	#snapshot(entry: JobEntry): SchedulerJobSnapshot {
		return {
			config: entry.config,
			state: entry.state,
			powerAssertionActive: this.#activeAssertions.has(entry.config.id),
		};
	}

	#recordHistory(record: AutomationRunRecord): void {
		this.#history.push(record);
		if (this.#history.length > MAX_HISTORY_RECORDS) {
			this.#history = this.#history.slice(-MAX_HISTORY_RECORDS);
		}
	}

	async #loadPersistedState(): Promise<Record<string, AutomationJobRuntimeState>> {
		const statePath = this.#statePath();
		if (!statePath) return {};
		try {
			const parsed: unknown = await Bun.file(statePath).json();
			if (isRecord(parsed) && isRecord(parsed.jobs)) {
				return parsed.jobs as Record<string, AutomationJobRuntimeState>;
			}
		} catch (error) {
			if (!isEnoent(error)) {
				logger.warn("Failed to read scheduler state", { statePath, error: errorMessage(error) });
			}
		}
		return {};
	}

	async #persistState(): Promise<void> {
		const statePath = this.#statePath();
		if (!statePath) return;
		const jobs: Record<string, AutomationJobRuntimeState> = {};
		for (const [id, entry] of this.#jobs) {
			jobs[id] = entry.state;
		}
		const payload: PersistedSchedulerState = { version: 1, jobs };
		await Bun.write(statePath, JSON.stringify(payload, null, 2));
	}

	async #loadHistory(): Promise<void> {
		const historyPath = this.#historyPath();
		if (!historyPath) return;
		try {
			const parsed: unknown = await Bun.file(historyPath).json();
			if (isRecord(parsed) && Array.isArray(parsed.records)) {
				this.#history = (parsed.records as AutomationRunRecord[]).slice(-MAX_HISTORY_RECORDS);
			}
		} catch (error) {
			if (!isEnoent(error)) {
				logger.warn("Failed to read scheduler history", { historyPath, error: errorMessage(error) });
			}
		}
	}

	async #persistHistory(): Promise<void> {
		const historyPath = this.#historyPath();
		if (!historyPath) return;
		const payload: PersistedSchedulerHistory = { version: 1, records: this.#history };
		await Bun.write(historyPath, JSON.stringify(payload, null, 2));
	}
}

export function createSchedulerModule(options: SchedulerControllerOptions = {}): {
	module: DaemonModule;
	controller: SchedulerController;
} {
	const controller = new SchedulerController(options);
	const module: DaemonModule = {
		kind: SCHEDULER_KIND,
		version: SCHEDULER_VERSION,
		policy: () => POLICY,
		init: context => controller.init(context),
		open: (_context, request) => {
			if (request.scope.kind !== "global" || request.key !== SCHEDULER_UNIT_KEY) {
				throw new Error(`Expected global ${SCHEDULER_KIND} unit with key "${SCHEDULER_UNIT_KEY}"`);
			}
			return controller.openUnit(request);
		},
		async call(_context, method, params): Promise<unknown> {
			switch (method) {
				case "list":
					return controller.list();
				case "reload":
					return controller.reload();
				case "triggerNow": {
					if (!isRecord(params) || typeof params.id !== "string" || params.id.length === 0) {
						throw new Error("scheduler.triggerNow requires a non-empty string id");
					}
					return controller.triggerNow(params.id, params.awaitCompletion === true);
				}
				case "resetCircuit": {
					if (!isRecord(params) || typeof params.id !== "string" || params.id.length === 0) {
						throw new Error("scheduler.resetCircuit requires a non-empty string id");
					}
					return controller.resetCircuit(params.id);
				}
				case "approvePending": {
					if (!isRecord(params) || typeof params.id !== "string" || params.id.length === 0) {
						throw new Error("scheduler.approvePending requires a non-empty string id");
					}
					return controller.approvePending(params.id, params.awaitCompletion === true);
				}
				case "history": {
					const id = isRecord(params) && typeof params.id === "string" ? params.id : undefined;
					const limit = isRecord(params) && typeof params.limit === "number" ? params.limit : undefined;
					return controller.history(id, limit);
				}
				default:
					throw new Error(`Unknown scheduler method: ${method}`);
			}
		},
		blocksUpgrade: () => controller.hasActiveRuns(),
		dispose: () => controller.dispose(),
	};
	return { module, controller };
}

const defaultScheduler = createSchedulerModule();
export const schedulerModule: DaemonModule = defaultScheduler.module;
export const schedulerController: SchedulerController = defaultScheduler.controller;
