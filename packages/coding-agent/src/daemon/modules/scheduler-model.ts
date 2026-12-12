/**
 * Pure deterministic state machine, schedule math, and validation for the
 * daemon automation scheduler.
 *
 * Intentionally free of side-effectful imports (`node:fs`, Bun I/O, daemon
 * transport, native bindings) so formal verification can import and explore
 * its state space directly.
 */

export type AutomationApprovalMode = "review" | "auto" | "turbo";
export type AutomationMissedRunPolicy = "skip" | "catchup-once";

export type AutomationSchedule =
	| { readonly kind: "interval"; readonly everyMs: number }
	| { readonly kind: "cron"; readonly expr: string }
	| { readonly kind: "once"; readonly runAtMs: number };

export interface AutomationJobConfig {
	readonly id: string;
	readonly name: string;
	readonly enabled: boolean;
	readonly cwd: string;
	readonly schedule: AutomationSchedule;
	readonly prompt?: string;
	readonly workflowPath?: string;
	readonly approvalMode: AutomationApprovalMode;
	readonly preventSleep?: boolean;
	readonly missedRunPolicy?: AutomationMissedRunPolicy;
	readonly maxCostUsd?: number;
	readonly maxConsecutiveFailures?: number;
	readonly timeoutMs?: number;
}

export type CircuitTripReason = "max-cost" | "max-consecutive-failures";

export type AutomationRunTrigger = "scheduled" | "catchup" | "manual" | "approved";

export interface AutomationRunRecord {
	readonly runId: string;
	readonly jobId: string;
	readonly trigger: AutomationRunTrigger;
	readonly startedAtMs: number;
	readonly finishedAtMs: number;
	readonly ok: boolean;
	readonly timedOut: boolean;
	readonly exitCode?: number;
	readonly costUsd: number;
	readonly error?: string;
}

export interface AutomationJobRuntimeState {
	readonly id: string;
	readonly enabled: boolean;
	readonly running: boolean;
	readonly awaitingApproval: boolean;
	readonly pendingApprovalTriggerAtMs?: number;
	readonly activeAssertions: number;
	readonly nextRunAtMs?: number;
	readonly lastRunAtMs?: number;
	readonly lastFinishedAtMs?: number;
	readonly lastResult?: "ok" | "error" | "timeout" | "rejected";
	readonly lastError?: string;
	readonly consecutiveFailures: number;
	readonly totalCostUsd: number;
	readonly circuitTripped: boolean;
	readonly tripReason?: CircuitTripReason;
	readonly completedOnce: boolean;
}

export interface SchedulerPolicyOptions {
	readonly allowTurbo: boolean;
}

export type SchedulerAction =
	| { readonly type: "tick"; readonly nowMs: number }
	| { readonly type: "wake"; readonly nowMs: number }
	| { readonly type: "approve"; readonly nowMs: number }
	| { readonly type: "triggerNow"; readonly nowMs: number }
	| {
			readonly type: "complete";
			readonly nowMs: number;
			readonly ok: boolean;
			readonly costUsd: number;
			readonly exitCode?: number;
			readonly error?: string;
	  }
	| { readonly type: "timeout"; readonly nowMs: number; readonly costUsd?: number }
	| { readonly type: "resetCircuit"; readonly nowMs: number }
	| { readonly type: "shutdown" };

export interface SchedulerDispatch {
	readonly jobId: string;
	readonly trigger: AutomationRunTrigger;
	readonly cliApprovalMode: "write" | "yolo";
	readonly acquirePowerAssertion: boolean;
}

export interface SchedulerTransitionResult {
	readonly state: AutomationJobRuntimeState;
	readonly dispatch?: SchedulerDispatch;
	readonly rejectedReason?: string;
}

export const AUTOMATION_ID_PATTERN = /^[a-zA-Z0-9._-]+$/;
export const DEFAULT_MAX_CONSECUTIVE_FAILURES = 3;
export const DEFAULT_AUTOMATION_TIMEOUT_MS = 300_000;
const ONE_MINUTE_MS = 60_000;
const CRON_SEARCH_DAYS = 366 * 4 + 1;

const MONTH_ALIASES: Readonly<Record<string, number>> = {
	jan: 1,
	feb: 2,
	mar: 3,
	apr: 4,
	may: 5,
	jun: 6,
	jul: 7,
	aug: 8,
	sep: 9,
	oct: 10,
	nov: 11,
	dec: 12,
};

const WEEKDAY_ALIASES: Readonly<Record<string, number>> = {
	sun: 0,
	mon: 1,
	tue: 2,
	wed: 3,
	thu: 4,
	fri: 5,
	sat: 6,
};

export interface ParsedCronField {
	readonly wildcard: boolean;
	readonly values: ReadonlySet<number>;
}

export interface ParsedCronExpression {
	readonly minute: ParsedCronField;
	readonly hour: ParsedCronField;
	readonly dayOfMonth: ParsedCronField;
	readonly month: ParsedCronField;
	readonly dayOfWeek: ParsedCronField;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseCronTokenValue(
	raw: string,
	min: number,
	max: number,
	aliases?: Readonly<Record<string, number>>,
	normalizeSevenToZero = false,
): number {
	const lowered = raw.trim().toLowerCase();
	let value: number;
	if (aliases && lowered in aliases) {
		value = aliases[lowered]!;
	} else {
		if (!/^\d+$/.test(lowered)) {
			throw new Error(`Invalid cron value "${raw}"`);
		}
		value = Number.parseInt(lowered, 10);
	}
	if (!Number.isInteger(value) || value < min || value > max) {
		throw new Error(`Cron value "${raw}" out of range [${min}, ${max}]`);
	}
	if (normalizeSevenToZero && value === 7) return 0;
	return value;
}

function parseCronField(
	rawField: string,
	min: number,
	max: number,
	aliases?: Readonly<Record<string, number>>,
	normalizeSevenToZero = false,
): ParsedCronField {
	const field = rawField.trim();
	if (!field) throw new Error("Empty cron field");
	if (field === "*") {
		const values = new Set<number>();
		for (let v = min; v <= max; v++) values.add(normalizeSevenToZero && v === 7 ? 0 : v);
		return { wildcard: true, values };
	}

	const values = new Set<number>();
	for (const part of field.split(",")) {
		const trimmed = part.trim();
		if (!trimmed) throw new Error(`Invalid cron list "${rawField}"`);
		const slashParts = trimmed.split("/");
		if (slashParts.length > 2) throw new Error(`Invalid cron step "${trimmed}"`);
		const rangePart = slashParts[0]!;
		const step = slashParts.length === 2 ? Number.parseInt(slashParts[1]!, 10) : 1;
		if (slashParts.length === 2 && (!/^\d+$/.test(slashParts[1]!) || !Number.isInteger(step) || step <= 0)) {
			throw new Error(`Invalid cron step "${trimmed}"`);
		}

		let start: number;
		let end: number;
		if (rangePart === "*") {
			start = min;
			end = max;
		} else if (rangePart.includes("-")) {
			const bounds = rangePart.split("-");
			if (bounds.length !== 2) throw new Error(`Invalid cron range "${rangePart}"`);
			start = parseCronTokenValue(bounds[0]!, min, max, aliases, false);
			end = parseCronTokenValue(bounds[1]!, min, max, aliases, false);
			if (start > end) throw new Error(`Cron range start > end in "${rangePart}"`);
		} else {
			start = parseCronTokenValue(rangePart, min, max, aliases, false);
			end = slashParts.length === 2 ? max : start;
		}

		for (let v = start; v <= end; v += step) {
			values.add(normalizeSevenToZero && v === 7 ? 0 : v);
		}
	}

	if (values.size === 0) throw new Error(`Cron field "${rawField}" matched no values`);
	return { wildcard: false, values };
}

/** Parse a standard 5-field cron expression (`min hour dom month dow`). */
export function parseCronExpression(expr: string): ParsedCronExpression {
	const parts = expr.trim().split(/\s+/);
	if (parts.length !== 5) {
		throw new Error(`Cron expression must have 5 fields, got ${parts.length}: "${expr}"`);
	}
	return {
		minute: parseCronField(parts[0]!, 0, 59),
		hour: parseCronField(parts[1]!, 0, 23),
		dayOfMonth: parseCronField(parts[2]!, 1, 31),
		month: parseCronField(parts[3]!, 1, 12, MONTH_ALIASES),
		dayOfWeek: parseCronField(parts[4]!, 0, 7, WEEKDAY_ALIASES, true),
	};
}

function cronDayMatches(parsed: ParsedCronExpression, dom: number, dow: number): boolean {
	const domMatch = parsed.dayOfMonth.values.has(dom);
	const dowMatch = parsed.dayOfWeek.values.has(dow);
	if (parsed.dayOfMonth.wildcard && parsed.dayOfWeek.wildcard) return true;
	if (parsed.dayOfMonth.wildcard) return dowMatch;
	if (parsed.dayOfWeek.wildcard) return domMatch;
	return domMatch || dowMatch;
}

/**
 * Compute the next UTC/local-calendar cron firing timestamp strictly after `afterMs`,
 * aligned to the start of the matching minute (`:00.000`).
 */
export function nextCronRunAtMs(expr: string, afterMs: number): number {
	const parsed = parseCronExpression(expr);
	const startMs = Math.floor(afterMs / ONE_MINUTE_MS) * ONE_MINUTE_MS + ONE_MINUTE_MS;
	const cursor = new Date(startMs);
	cursor.setSeconds(0, 0);

	const sortedMinutes = [...parsed.minute.values].sort((a, b) => a - b);
	const sortedHours = [...parsed.hour.values].sort((a, b) => a - b);

	const startDayMs = new Date(cursor.getFullYear(), cursor.getMonth(), cursor.getDate()).getTime();
	for (let dayOffset = 0; dayOffset <= CRON_SEARCH_DAYS; dayOffset++) {
		const dayDate = new Date(startDayMs + dayOffset * 86_400_000);
		const year = dayDate.getFullYear();
		const month = dayDate.getMonth() + 1;
		if (!parsed.month.values.has(month)) continue;
		const dom = dayDate.getDate();
		const dow = dayDate.getDay();
		if (!cronDayMatches(parsed, dom, dow)) continue;

		const minHour = dayOffset === 0 ? cursor.getHours() : 0;
		for (const hour of sortedHours) {
			if (hour < minHour) continue;
			const minMinute = dayOffset === 0 && hour === cursor.getHours() ? cursor.getMinutes() : 0;
			for (const minute of sortedMinutes) {
				if (minute < minMinute) continue;
				const candidate = new Date(year, month - 1, dom, hour, minute, 0, 0).getTime();
				if (candidate > afterMs) return candidate;
			}
		}
	}

	throw new Error(`Cron expression "${expr}" has no valid firing time within ${CRON_SEARCH_DAYS} days`);
}

/** Validate and normalize a raw JSON object as an {@link AutomationJobConfig}. */
export function validateAutomationJobConfig(raw: unknown): AutomationJobConfig {
	if (!isPlainRecord(raw)) {
		throw new Error("Automation config must be a JSON object");
	}
	if (typeof raw.id !== "string" || !AUTOMATION_ID_PATTERN.test(raw.id)) {
		throw new Error(`Invalid automation id: must match ${AUTOMATION_ID_PATTERN.source}`);
	}
	if (typeof raw.name !== "string" || raw.name.trim().length === 0) {
		throw new Error(`Automation "${raw.id}" must have a non-empty string name`);
	}
	if (typeof raw.enabled !== "boolean") {
		throw new Error(`Automation "${raw.id}" must specify boolean "enabled"`);
	}
	if (typeof raw.cwd !== "string" || raw.cwd.trim().length === 0) {
		throw new Error(`Automation "${raw.id}" must specify a non-empty string "cwd"`);
	}
	if (!isPlainRecord(raw.schedule) || typeof raw.schedule.kind !== "string") {
		throw new Error(`Automation "${raw.id}" must specify a valid "schedule" object`);
	}

	let schedule: AutomationSchedule;
	switch (raw.schedule.kind) {
		case "interval": {
			if (
				typeof raw.schedule.everyMs !== "number" ||
				!Number.isFinite(raw.schedule.everyMs) ||
				raw.schedule.everyMs <= 0
			) {
				throw new Error(`Automation "${raw.id}" interval schedule requires positive finite everyMs`);
			}
			schedule = { kind: "interval", everyMs: raw.schedule.everyMs };
			break;
		}
		case "cron": {
			if (typeof raw.schedule.expr !== "string") {
				throw new Error(`Automation "${raw.id}" cron schedule requires string expr`);
			}
			parseCronExpression(raw.schedule.expr);
			schedule = { kind: "cron", expr: raw.schedule.expr.trim() };
			break;
		}
		case "once": {
			if (typeof raw.schedule.runAtMs !== "number" || !Number.isFinite(raw.schedule.runAtMs)) {
				throw new Error(`Automation "${raw.id}" once schedule requires finite runAtMs`);
			}
			schedule = { kind: "once", runAtMs: raw.schedule.runAtMs };
			break;
		}
		default:
			throw new Error(`Automation "${raw.id}" has unsupported schedule kind "${String(raw.schedule.kind)}"`);
	}

	const prompt = typeof raw.prompt === "string" && raw.prompt.trim().length > 0 ? raw.prompt : undefined;
	const workflowPath =
		typeof raw.workflowPath === "string" && raw.workflowPath.trim().length > 0 ? raw.workflowPath : undefined;
	if (!prompt && !workflowPath) {
		throw new Error(`Automation "${raw.id}" must define either non-empty "prompt" or "workflowPath"`);
	}
	if (raw.prompt !== undefined && typeof raw.prompt !== "string") {
		throw new Error(`Automation "${raw.id}" prompt must be a string`);
	}
	if (raw.workflowPath !== undefined && typeof raw.workflowPath !== "string") {
		throw new Error(`Automation "${raw.id}" workflowPath must be a string`);
	}

	if (raw.approvalMode !== "review" && raw.approvalMode !== "auto" && raw.approvalMode !== "turbo") {
		throw new Error(`Automation "${raw.id}" approvalMode must be "review", "auto", or "turbo"`);
	}
	if (raw.preventSleep !== undefined && typeof raw.preventSleep !== "boolean") {
		throw new Error(`Automation "${raw.id}" preventSleep must be a boolean`);
	}
	if (raw.missedRunPolicy !== undefined && raw.missedRunPolicy !== "skip" && raw.missedRunPolicy !== "catchup-once") {
		throw new Error(`Automation "${raw.id}" missedRunPolicy must be "skip" or "catchup-once"`);
	}
	if (
		raw.maxCostUsd !== undefined &&
		(typeof raw.maxCostUsd !== "number" || !Number.isFinite(raw.maxCostUsd) || raw.maxCostUsd < 0)
	) {
		throw new Error(`Automation "${raw.id}" maxCostUsd must be a non-negative finite number`);
	}
	if (
		raw.maxConsecutiveFailures !== undefined &&
		(typeof raw.maxConsecutiveFailures !== "number" ||
			!Number.isInteger(raw.maxConsecutiveFailures) ||
			raw.maxConsecutiveFailures < 1)
	) {
		throw new Error(`Automation "${raw.id}" maxConsecutiveFailures must be an integer >= 1`);
	}
	if (
		raw.timeoutMs !== undefined &&
		(typeof raw.timeoutMs !== "number" || !Number.isInteger(raw.timeoutMs) || raw.timeoutMs < 1)
	) {
		throw new Error(`Automation "${raw.id}" timeoutMs must be an integer >= 1`);
	}

	return {
		id: raw.id,
		name: raw.name,
		enabled: raw.enabled,
		cwd: raw.cwd,
		schedule,
		...(prompt !== undefined ? { prompt } : {}),
		...(workflowPath !== undefined ? { workflowPath } : {}),
		approvalMode: raw.approvalMode,
		...(raw.preventSleep !== undefined ? { preventSleep: raw.preventSleep } : {}),
		...(raw.missedRunPolicy !== undefined ? { missedRunPolicy: raw.missedRunPolicy } : {}),
		...(raw.maxCostUsd !== undefined ? { maxCostUsd: raw.maxCostUsd } : {}),
		...(raw.maxConsecutiveFailures !== undefined ? { maxConsecutiveFailures: raw.maxConsecutiveFailures } : {}),
		...(raw.timeoutMs !== undefined ? { timeoutMs: raw.timeoutMs } : {}),
	};
}

/** Compute the next scheduled run time strictly after `afterMs` (or from `previousDueMs` for intervals). */
export function advanceNextRunAtMs(
	schedule: AutomationSchedule,
	afterMs: number,
	previousDueMs?: number,
): number | undefined {
	switch (schedule.kind) {
		case "interval": {
			if (previousDueMs !== undefined && previousDueMs <= afterMs) {
				const steps = Math.floor((afterMs - previousDueMs) / schedule.everyMs) + 1;
				return previousDueMs + steps * schedule.everyMs;
			}
			return afterMs + schedule.everyMs;
		}
		case "cron":
			return nextCronRunAtMs(schedule.expr, afterMs);
		case "once":
			return undefined;
	}
}

function initialNextRunAtMs(job: AutomationJobConfig, nowMs: number, completedOnce: boolean): number | undefined {
	if (!job.enabled) return undefined;
	if (job.schedule.kind === "once") {
		return completedOnce ? undefined : job.schedule.runAtMs;
	}
	return advanceNextRunAtMs(job.schedule, nowMs);
}

/** Create initial runtime state for a newly discovered automation job. */
export function createInitialJobState(job: AutomationJobConfig, nowMs: number): AutomationJobRuntimeState {
	return {
		id: job.id,
		enabled: job.enabled,
		running: false,
		awaitingApproval: false,
		activeAssertions: 0,
		nextRunAtMs: initialNextRunAtMs(job, nowMs, false),
		consecutiveFailures: 0,
		totalCostUsd: 0,
		circuitTripped: false,
		completedOnce: false,
	};
}

function schedulesEqual(a: AutomationSchedule, b: AutomationSchedule): boolean {
	if (a.kind !== b.kind) return false;
	switch (a.kind) {
		case "interval":
			return b.kind === "interval" && a.everyMs === b.everyMs;
		case "cron":
			return b.kind === "cron" && a.expr === b.expr;
		case "once":
			return b.kind === "once" && a.runAtMs === b.runAtMs;
	}
}

/** Reconcile persisted job runtime state against a reloaded job definition. */
export function reconcileJobState(
	job: AutomationJobConfig,
	previous: AutomationJobRuntimeState | undefined,
	nowMs: number,
	previousConfig?: AutomationJobConfig,
): AutomationJobRuntimeState {
	if (!previous) return createInitialJobState(job, nowMs);
	const scheduleChanged = previousConfig ? !schedulesEqual(job.schedule, previousConfig.schedule) : false;
	const completedOnce = scheduleChanged ? false : previous.completedOnce;
	let nextRunAtMs: number | undefined;
	if (job.enabled) {
		if (job.schedule.kind === "once") {
			nextRunAtMs = completedOnce ? undefined : job.schedule.runAtMs;
		} else if (!scheduleChanged && previous.nextRunAtMs !== undefined) {
			nextRunAtMs = previous.nextRunAtMs;
		} else {
			nextRunAtMs = advanceNextRunAtMs(job.schedule, nowMs);
		}
	}
	return {
		...previous,
		id: job.id,
		enabled: job.enabled,
		// Any previously-running job could not survive daemon restart; clear running and assertion count.
		running: false,
		activeAssertions: 0,
		...(job.approvalMode !== "review"
			? {
					awaitingApproval: false,
					pendingApprovalTriggerAtMs: undefined,
				}
			: {}),
		nextRunAtMs,
		completedOnce,
	};
}

function hasReachedCostCap(job: AutomationJobConfig, state: AutomationJobRuntimeState): boolean {
	return job.maxCostUsd !== undefined && state.totalCostUsd >= job.maxCostUsd;
}

function resolveCliApprovalMode(
	approvalMode: AutomationApprovalMode,
	policy: SchedulerPolicyOptions,
): { ok: true; cliApprovalMode: "write" | "yolo" } | { ok: false; reason: string } {
	if (approvalMode === "auto") {
		return { ok: true, cliApprovalMode: "write" };
	}
	if (approvalMode === "turbo") {
		if (!policy.allowTurbo) {
			return { ok: false, reason: "turbo-disabled-by-policy" };
		}
		return { ok: true, cliApprovalMode: "yolo" };
	}
	return { ok: false, reason: "awaiting-approval" };
}

function isMissedTrigger(schedule: AutomationSchedule, dueAtMs: number, nowMs: number, isWake: boolean): boolean {
	if (nowMs <= dueAtMs) return false;
	if (isWake) return true;
	switch (schedule.kind) {
		case "interval":
			return nowMs - dueAtMs >= schedule.everyMs;
		case "cron":
		case "once":
			return nowMs - dueAtMs >= ONE_MINUTE_MS;
	}
}

function dispatchForJob(
	job: AutomationJobConfig,
	state: AutomationJobRuntimeState,
	nowMs: number,
	trigger: AutomationRunTrigger,
	cliApprovalMode: "write" | "yolo",
	nextRunAtMs: number | undefined,
	completedOnce: boolean,
): SchedulerTransitionResult {
	const acquirePowerAssertion = Boolean(job.preventSleep);
	return {
		state: {
			...state,
			running: true,
			awaitingApproval: false,
			pendingApprovalTriggerAtMs: undefined,
			activeAssertions: acquirePowerAssertion ? 1 : 0,
			lastRunAtMs: nowMs,
			nextRunAtMs,
			completedOnce,
		},
		dispatch: {
			jobId: job.id,
			trigger,
			cliApprovalMode,
			acquirePowerAssertion,
		},
	};
}

function applyDueTrigger(
	job: AutomationJobConfig,
	state: AutomationJobRuntimeState,
	nowMs: number,
	isWake: boolean,
	policy: SchedulerPolicyOptions,
): SchedulerTransitionResult {
	if (!state.enabled || state.nextRunAtMs === undefined) {
		return { state: state.enabled ? state : { ...state, nextRunAtMs: undefined } };
	}
	const dueAtMs = state.nextRunAtMs;
	if (nowMs < dueAtMs) {
		return { state };
	}

	const advancedNextRunAtMs = advanceNextRunAtMs(job.schedule, nowMs, dueAtMs);
	const completedOnce = job.schedule.kind === "once" ? true : state.completedOnce;

	// Single-flight lock & circuit finality: never dispatch while running or tripped.
	if (state.running) {
		return {
			state: {
				...state,
				nextRunAtMs: advancedNextRunAtMs,
				completedOnce,
			},
			rejectedReason: "already-running",
		};
	}
	if (state.circuitTripped || hasReachedCostCap(job, state)) {
		return {
			state: {
				...state,
				nextRunAtMs: advancedNextRunAtMs,
				completedOnce,
				circuitTripped: true,
				tripReason: state.tripReason ?? "max-cost",
			},
			rejectedReason: "circuit-tripped",
		};
	}

	const missed = isMissedTrigger(job.schedule, dueAtMs, nowMs, isWake);
	const missedPolicy: AutomationMissedRunPolicy = job.missedRunPolicy ?? "skip";
	if (missed && missedPolicy === "skip") {
		return {
			state: {
				...state,
				nextRunAtMs: advancedNextRunAtMs,
				completedOnce,
			},
		};
	}

	// Review mode is fail-closed on scheduled/wake triggers: require explicit approval.
	if (job.approvalMode === "review") {
		return {
			state: {
				...state,
				awaitingApproval: true,
				pendingApprovalTriggerAtMs: state.pendingApprovalTriggerAtMs ?? nowMs,
				nextRunAtMs: advancedNextRunAtMs,
				completedOnce,
			},
		};
	}

	const modeResult = resolveCliApprovalMode(job.approvalMode, policy);
	if (!modeResult.ok) {
		return {
			state: {
				...state,
				lastResult: "rejected",
				lastError: modeResult.reason,
				nextRunAtMs: advancedNextRunAtMs,
				completedOnce,
			},
			rejectedReason: modeResult.reason,
		};
	}

	return dispatchForJob(
		job,
		state,
		nowMs,
		missed ? "catchup" : "scheduled",
		modeResult.cliApprovalMode,
		advancedNextRunAtMs,
		completedOnce,
	);
}

function finalizeRun(
	job: AutomationJobConfig,
	state: AutomationJobRuntimeState,
	nowMs: number,
	ok: boolean,
	timedOut: boolean,
	costUsd: number,
	error?: string,
): SchedulerTransitionResult {
	if (!state.running) {
		return {
			state: {
				...state,
				activeAssertions: 0,
			},
		};
	}

	const sanitizedCost = Number.isFinite(costUsd) && costUsd > 0 ? costUsd : 0;
	const totalCostUsd = state.totalCostUsd + sanitizedCost;
	const consecutiveFailures = ok ? 0 : state.consecutiveFailures + 1;
	const maxFailures = job.maxConsecutiveFailures ?? DEFAULT_MAX_CONSECUTIVE_FAILURES;

	let circuitTripped = state.circuitTripped;
	let tripReason = state.tripReason;
	if (job.maxCostUsd !== undefined && totalCostUsd >= job.maxCostUsd) {
		circuitTripped = true;
		tripReason = "max-cost";
	} else if (consecutiveFailures >= maxFailures) {
		circuitTripped = true;
		tripReason = "max-consecutive-failures";
	}

	return {
		state: {
			...state,
			running: false,
			activeAssertions: 0,
			lastFinishedAtMs: nowMs,
			lastResult: timedOut ? "timeout" : ok ? "ok" : "error",
			lastError: ok ? undefined : (error ?? (timedOut ? "Timed out" : "Run failed")),
			consecutiveFailures,
			totalCostUsd,
			circuitTripped,
			tripReason,
		},
	};
}

/**
 * Advance one automation job's state machine deterministically for `action`.
 * Enforces single-flight locking, missed-run bounds, fail-closed review & turbo
 * policies, circuit-breaker finality, and PowerAssertion balance invariants.
 */
export function stepJobState(
	job: AutomationJobConfig,
	state: AutomationJobRuntimeState,
	action: SchedulerAction,
	policy: SchedulerPolicyOptions = { allowTurbo: false },
): SchedulerTransitionResult {
	switch (action.type) {
		case "tick":
			return applyDueTrigger(job, state, action.nowMs, false, policy);
		case "wake":
			return applyDueTrigger(job, state, action.nowMs, true, policy);
		case "approve": {
			if (state.running) {
				return { state, rejectedReason: "already-running" };
			}
			if (state.circuitTripped || hasReachedCostCap(job, state)) {
				return {
					state: state.circuitTripped
						? state
						: {
								...state,
								circuitTripped: true,
								tripReason: state.tripReason ?? "max-cost",
								awaitingApproval: false,
								pendingApprovalTriggerAtMs: undefined,
							},
					rejectedReason: "circuit-tripped",
				};
			}
			if (!state.awaitingApproval) {
				return { state, rejectedReason: "no-pending-approval" };
			}
			if (job.approvalMode === "turbo" && !policy.allowTurbo) {
				return {
					state: {
						...state,
						lastResult: "rejected",
						lastError: "turbo-disabled-by-policy",
					},
					rejectedReason: "turbo-disabled-by-policy",
				};
			}
			const cliApprovalMode = job.approvalMode === "turbo" ? "yolo" : "write";
			return dispatchForJob(
				job,
				state,
				action.nowMs,
				"approved",
				cliApprovalMode,
				state.nextRunAtMs,
				state.completedOnce,
			);
		}
		case "triggerNow": {
			if (state.running) {
				return { state, rejectedReason: "already-running" };
			}
			if (state.circuitTripped || hasReachedCostCap(job, state)) {
				return {
					state: state.circuitTripped
						? state
						: {
								...state,
								circuitTripped: true,
								tripReason: state.tripReason ?? "max-cost",
							},
					rejectedReason: "circuit-tripped",
				};
			}
			if (job.approvalMode === "review") {
				return {
					state: {
						...state,
						awaitingApproval: true,
						pendingApprovalTriggerAtMs: state.pendingApprovalTriggerAtMs ?? action.nowMs,
					},
					rejectedReason: "awaiting-approval",
				};
			}
			const modeResult = resolveCliApprovalMode(job.approvalMode, policy);
			if (!modeResult.ok) {
				return {
					state: {
						...state,
						lastResult: "rejected",
						lastError: modeResult.reason,
					},
					rejectedReason: modeResult.reason,
				};
			}
			return dispatchForJob(
				job,
				state,
				action.nowMs,
				"manual",
				modeResult.cliApprovalMode,
				state.nextRunAtMs,
				state.completedOnce,
			);
		}
		case "complete":
			return finalizeRun(job, state, action.nowMs, action.ok, false, action.costUsd, action.error);
		case "timeout":
			return finalizeRun(job, state, action.nowMs, false, true, action.costUsd ?? 0, "Timed out");
		case "resetCircuit": {
			const nextRunAtMs =
				job.enabled && job.schedule.kind !== "once"
					? advanceNextRunAtMs(job.schedule, action.nowMs)
					: state.nextRunAtMs;
			return {
				state: {
					...state,
					consecutiveFailures: 0,
					totalCostUsd: 0,
					circuitTripped: false,
					tripReason: undefined,
					nextRunAtMs,
				},
			};
		}
		case "shutdown":
			return {
				state: {
					...state,
					running: false,
					activeAssertions: 0,
				},
			};
	}
}
