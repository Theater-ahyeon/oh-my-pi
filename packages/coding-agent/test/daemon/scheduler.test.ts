import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { runAutomationsCommand } from "../../src/commands/automations";
import { Settings } from "../../src/config/settings";
import {
	buildAutomationSpawnSpec,
	createSchedulerModule,
	extractCostUsdFromJsonOutput,
	resolveAutomationsDir,
	SchedulerController,
	verifyTrustedWorkflowPath,
} from "../../src/daemon/modules/scheduler";
import {
	type AutomationJobConfig,
	createInitialJobState,
	nextCronRunAtMs,
	parseCronExpression,
	reconcileJobState,
	stepJobState,
	validateAutomationJobConfig,
} from "../../src/daemon/modules/scheduler-model";
import { DAEMON_IDLE_EXIT_GRACE_ENV, type DaemonClient, SCHEDULER_KIND } from "../../src/daemon/protocol";
import type { ModuleContext } from "../../src/daemon/module";
import { allowTurboAutomations, cfgAutomationsAllowTurbo } from "../../src/daemon/settings";
import * as powerAssertionBackend from "../../src/session/power-assertion-backend";
import { __saveDirsForTests, setAgentDir } from "@oh-my-pi/pi-utils";
import { TestDaemon } from "../fixtures/daemon-proc-harness";

const tempDirs: string[] = [];
const controllers: SchedulerController[] = [];
const daemons: TestDaemon[] = [];
let restoreDirs: (() => void) | undefined;

async function makeTempDir(prefix = "omp-sched-test-"): Promise<string> {
	const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
	tempDirs.push(dir);
	return dir;
}

async function writeAutomation(dir: string, job: AutomationJobConfig): Promise<string> {
	const filePath = path.join(dir, `${job.id}.json`);
	await Bun.write(filePath, JSON.stringify(job, null, 2));
	return filePath;
}

function baseJob(overrides: Partial<AutomationJobConfig> = {}): AutomationJobConfig {
	return {
		id: "sample-job",
		name: "Sample Automation",
		enabled: true,
		cwd: os.tmpdir(),
		schedule: { kind: "interval", everyMs: 60_000 },
		prompt: "Summarize repo status",
		approvalMode: "auto",
		...overrides,
	};
}

afterEach(async () => {
	vi.restoreAllMocks();
	restoreDirs?.();
	restoreDirs = undefined;
	while (controllers.length > 0) {
		await controllers.pop()!.dispose();
	}
	while (daemons.length > 0) {
		await daemons.pop()!.dispose();
	}
	while (tempDirs.length > 0) {
		await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
	}
});

describe("scheduler-model pure state machine & schedule math", () => {
	it("parses standard 5-field cron expressions and computes next firing minute", () => {
		const parsed = parseCronExpression("15 */6 1-5 * mon-fri");
		expect(parsed.minute.values.has(15)).toBe(true);
		expect(parsed.hour.values.has(0)).toBe(true);
		expect(parsed.hour.values.has(12)).toBe(true);

		// 2026-06-15 10:14:30 local -> next `*/15 * * * *` is 10:15:00 local
		const afterMs = new Date(2026, 5, 15, 10, 14, 30, 0).getTime();
		const expectedMs = new Date(2026, 5, 15, 10, 15, 0, 0).getTime();
		expect(nextCronRunAtMs("*/15 * * * *", afterMs)).toBe(expectedMs);

		// Weekday 7 normalizes to Sunday (0)
		const satNight = new Date(2026, 5, 13, 23, 59, 0, 0).getTime(); // Saturday
		const sunMidnight = new Date(2026, 5, 14, 0, 0, 0, 0).getTime(); // Sunday
		expect(nextCronRunAtMs("0 0 * * 7", satNight)).toBe(sunMidnight);
	});

	it("validates automation configs and rejects malformed ids or missing prompt/workflow", () => {
		expect(() => validateAutomationJobConfig({ ...baseJob(), id: "../evil" })).toThrow();
		expect(() => validateAutomationJobConfig({ ...baseJob(), prompt: undefined, workflowPath: undefined })).toThrow();
		expect(() => validateAutomationJobConfig({ ...baseJob(), schedule: { kind: "cron", expr: "bad" } })).toThrow();
		const valid = validateAutomationJobConfig(baseJob({ preventSleep: true, missedRunPolicy: "catchup-once" }));
		expect(valid.id).toBe("sample-job");
	});

	it("enforces missedRunPolicy skip vs catchup-once and single-flight locking", () => {
		const skipJob = baseJob({ schedule: { kind: "interval", everyMs: 1_000 }, missedRunPolicy: "skip" });
		const s0 = createInitialJobState(skipJob, 0);
		expect(s0.nextRunAtMs).toBe(1_000);

		const skipped = stepJobState(skipJob, s0, { type: "wake", nowMs: 5_500 });
		expect(skipped.dispatch).toBeUndefined();
		expect(skipped.state.nextRunAtMs).toBe(6_000);

		const catchupJob = baseJob({ schedule: { kind: "interval", everyMs: 1_000 }, missedRunPolicy: "catchup-once" });
		const c0 = createInitialJobState(catchupJob, 0);
		const caughtUp = stepJobState(catchupJob, c0, { type: "wake", nowMs: 5_500 });
		expect(caughtUp.dispatch?.trigger).toBe("catchup");
		expect(caughtUp.state.running).toBe(true);
		expect(caughtUp.state.nextRunAtMs).toBe(6_000);

		// Single-flight: second wake/tick while running emits zero dispatches
		const concurrent = stepJobState(catchupJob, caughtUp.state, { type: "wake", nowMs: 6_500 });
		expect(concurrent.dispatch).toBeUndefined();
		expect(concurrent.rejectedReason).toBe("already-running");
		expect(concurrent.state.nextRunAtMs).toBe(7_000);
	});

	it("enforces review fail-closed gate and turbo policy gate", () => {
		const reviewJob = baseJob({ approvalMode: "review", preventSleep: true });
		const r0 = createInitialJobState(reviewJob, 0);
		const due = stepJobState(reviewJob, r0, { type: "tick", nowMs: 60_000 });
		expect(due.dispatch).toBeUndefined();
		expect(due.state.awaitingApproval).toBe(true);
		expect(due.state.activeAssertions).toBe(0);

		const approved = stepJobState(reviewJob, due.state, { type: "approve", nowMs: 61_000 });
		expect(approved.dispatch).toEqual({
			jobId: reviewJob.id,
			trigger: "approved",
			cliApprovalMode: "write",
			acquirePowerAssertion: true,
		});
		expect(approved.state.running).toBe(true);
		expect(approved.state.awaitingApproval).toBe(false);
		expect(approved.state.activeAssertions).toBe(1);

		const turboJob = baseJob({ approvalMode: "turbo" });
		const t0 = createInitialJobState(turboJob, 0);
		const denied = stepJobState(turboJob, t0, { type: "tick", nowMs: 60_000 }, { allowTurbo: false });
		expect(denied.dispatch).toBeUndefined();
		expect(denied.rejectedReason).toBe("turbo-disabled-by-policy");
		expect(denied.state.lastResult).toBe("rejected");

		const allowed = stepJobState(turboJob, t0, { type: "tick", nowMs: 60_000 }, { allowTurbo: true });
		expect(allowed.dispatch?.cliApprovalMode).toBe("yolo");
	});
});

describe("scheduler controller runtime contracts", () => {
	it("balances startPowerAssertion / .stop() across success, failure, and shutdown while exposing live assertion counts", async () => {
		const root = await makeTempDir();
		const automationsDir = path.join(root, "automations");
		const stateDir = path.join(root, "state");
		const cwd = path.join(root, "repo");
		await fs.mkdir(cwd, { recursive: true });
		await writeAutomation(
			automationsDir,
			baseJob({ id: "caffeinated", cwd, preventSleep: true, approvalMode: "auto" }),
		);
		await writeAutomation(automationsDir, baseJob({ id: "plain", cwd, preventSleep: false, approvalMode: "auto" }));

		const stopSpy = vi.fn();
		const startSpy = spyOn(powerAssertionBackend, "startPowerAssertion").mockImplementation(() => ({
			stop: stopSpy,
		}));

		let gate = Promise.withResolvers<{ ok: boolean; costUsd: number; error?: string }>();
		let spawnStarted = Promise.withResolvers<void>();
		const controller = new SchedulerController({
			automationsDir,
			stateDir,
			allowTurbo: () => false,
			spawnRun: params => {
				if (params.job.id === "plain") {
					return Promise.resolve({ ok: true, costUsd: 0 });
				}
				spawnStarted.resolve();
				const onAbort = (): void => {
					gate.resolve({ ok: false, costUsd: 0, error: "Aborted" });
				};
				if (params.signal.aborted) onAbort();
				else params.signal.addEventListener("abort", onAbort, { once: true });
				return gate.promise;
			},
		});
		controllers.push(controller);
		await controller.init();

		// Plain job does not acquire power assertion
		const plainRes = await controller.triggerNow("plain", true);
		expect(plainRes.ok).toBe(true);
		expect(startSpy).toHaveBeenCalledTimes(0);

		// Caffeinated job acquires assertion while running and releases in finally on success
		const runningPromise = controller.triggerNow("caffeinated", true);
		await spawnStarted.promise;
		const liveList = controller.list();
		expect(liveList.activeAssertionCount).toBe(1);
		expect(liveList.jobs.find(j => j.config.id === "caffeinated")?.powerAssertionActive).toBe(true);
		expect(startSpy).toHaveBeenCalledWith({
			reason: "omp automation: Sample Automation",
			idle: true,
			system: true,
		});

		gate.resolve({ ok: true, costUsd: 0.01 });
		await runningPromise;
		expect(stopSpy).toHaveBeenCalledTimes(1);
		expect(controller.list().activeAssertionCount).toBe(0);
		expect(controller.list().jobs.find(j => j.config.id === "caffeinated")?.powerAssertionActive).toBe(false);

		// Failure path still releases assertion in finally
		gate = Promise.withResolvers<{ ok: boolean; costUsd: number; error?: string }>();
		spawnStarted = Promise.withResolvers<void>();
		const failPromise = controller.triggerNow("caffeinated", true);
		await spawnStarted.promise;
		expect(controller.list().activeAssertionCount).toBe(1);
		gate.reject(new Error("boom"));
		const failRes = await failPromise;
		expect(failRes.ok).toBe(false);
		expect(stopSpy).toHaveBeenCalledTimes(2);
		expect(controller.list().activeAssertionCount).toBe(0);

		// Dispose mid-run aborts via shutdownSignal and releases power assertion in finally
		gate = Promise.withResolvers<{ ok: boolean; costUsd: number; error?: string }>();
		spawnStarted = Promise.withResolvers<void>();
		const disposePromise = controller.triggerNow("caffeinated", true);
		await spawnStarted.promise;
		expect(controller.list().activeAssertionCount).toBe(1);
		await controller.dispose();
		await disposePromise;
		expect(stopSpy).toHaveBeenCalledTimes(3);
		expect(controller.list().activeAssertionCount).toBe(0);
	});

	it("aborts timed-out runs via AbortSignal and trips/resets cost and failure circuit breakers", async () => {
		const root = await makeTempDir();
		const automationsDir = path.join(root, "automations");
		const stateDir = path.join(root, "state");
		const cwd = path.join(root, "repo");
		await fs.mkdir(cwd, { recursive: true });

		await writeAutomation(
			automationsDir,
			baseJob({
				id: "timeout-job",
				cwd,
				approvalMode: "auto",
				timeoutMs: 30,
				maxConsecutiveFailures: 2,
				preventSleep: true,
			}),
		);
		await writeAutomation(
			automationsDir,
			baseJob({
				id: "cost-job",
				cwd,
				approvalMode: "auto",
				maxCostUsd: 0.05,
			}),
		);

		const stopSpy = vi.fn();
		spyOn(powerAssertionBackend, "startPowerAssertion").mockImplementation(() => ({ stop: stopSpy }));

		let nextCost = 0.03;
		const controller = new SchedulerController({
			automationsDir,
			stateDir,
			allowTurbo: () => false,
			spawnRun: async params => {
				if (params.job.id === "timeout-job") {
					const aborted = Promise.withResolvers<void>();
					params.signal.addEventListener("abort", () => aborted.resolve(), { once: true });
					await aborted.promise;
					return { ok: false, timedOut: true, costUsd: 0, error: "Timed out" };
				}
				return { ok: true, costUsd: nextCost };
			},
		});
		controllers.push(controller);
		await controller.init();

		// Two timeouts trip maxConsecutiveFailures=2
		const t1 = await controller.triggerNow("timeout-job", true);
		expect(t1.record?.timedOut).toBe(true);
		expect(t1.job.state.consecutiveFailures).toBe(1);
		expect(t1.job.state.circuitTripped).toBe(false);
		expect(stopSpy).toHaveBeenCalledTimes(1);

		const t2 = await controller.triggerNow("timeout-job", true);
		expect(t2.job.state.consecutiveFailures).toBe(2);
		expect(t2.job.state.circuitTripped).toBe(true);
		expect(t2.job.state.tripReason).toBe("max-consecutive-failures");
		expect(stopSpy).toHaveBeenCalledTimes(2);

		const blocked = await controller.triggerNow("timeout-job", true);
		expect(blocked.dispatched).toBe(false);
		expect(blocked.reason).toBe("circuit-tripped");

		await controller.resetCircuit("timeout-job");
		expect(controller.list().jobs.find(j => j.config.id === "timeout-job")?.state.circuitTripped).toBe(false);

		// Cost breaker trips at >= 0.05 and blocks until reset
		const c1 = await controller.triggerNow("cost-job", true);
		expect(c1.ok).toBe(true);
		expect(c1.job.state.circuitTripped).toBe(false);

		nextCost = 0.03;
		const c2 = await controller.triggerNow("cost-job", true);
		expect(c2.job.state.totalCostUsd).toBeCloseTo(0.06, 6);
		expect(c2.job.state.circuitTripped).toBe(true);
		expect(c2.job.state.tripReason).toBe("max-cost");

		const cBlocked = await controller.triggerNow("cost-job", true);
		expect(cBlocked.dispatched).toBe(false);
		expect(cBlocked.reason).toBe("circuit-tripped");

		await controller.resetCircuit("cost-job");
		nextCost = 0.01;
		const cAfterReset = await controller.triggerNow("cost-job", true);
		expect(cAfterReset.dispatched).toBe(true);
		expect(cAfterReset.job.state.totalCostUsd).toBeCloseTo(0.01, 6);
		expect(cAfterReset.job.state.circuitTripped).toBe(false);

		// Persisted state & history survive reload into a fresh controller
		await controller.dispose();
		const reloaded = new SchedulerController({
			automationsDir,
			stateDir,
			allowTurbo: () => false,
		});
		controllers.push(reloaded);
		await reloaded.init();
		expect(reloaded.history("cost-job").records.length).toBeGreaterThanOrEqual(3);
	});

	it("enforces review approval gate and operator-only automations.allowTurbo", async () => {
		const root = await makeTempDir();
		const automationsDir = path.join(root, "automations");
		const cwd = path.join(root, "repo");
		const agentDir = path.join(root, "agent");
		await fs.mkdir(path.join(cwd, ".omp"), { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });

		// Even if project .omp/config.yml tries to enable automations.allowTurbo, operator authority must reject it!
		await Bun.write(path.join(cwd, ".omp", "config.yml"), "automations:\n  allowTurbo: true\n");
		const projectSettings = await Settings.loadReadOnly({ cwd, agentDir });
		expect(cfgAutomationsAllowTurbo.get(projectSettings)).toBe(true);
		expect(allowTurboAutomations(projectSettings)).toBe(false);

		await writeAutomation(automationsDir, baseJob({ id: "review-job", cwd, approvalMode: "review" }));
		await writeAutomation(automationsDir, baseJob({ id: "turbo-job", cwd, approvalMode: "turbo" }));

		const seenModes: string[] = [];
		const controller = new SchedulerController({
			automationsDir,
			stateDir: path.join(root, "state"),
			allowTurbo: () => allowTurboAutomations(projectSettings),
			spawnRun: async params => {
				seenModes.push(params.cliApprovalMode);
				return { ok: true, costUsd: 0 };
			},
		});
		controllers.push(controller);
		await controller.init();

		// Review job requires explicit approvePending
		const triggerReview = await controller.triggerNow("review-job", true);
		expect(triggerReview.dispatched).toBe(false);
		expect(triggerReview.reason).toBe("awaiting-approval");
		expect(triggerReview.job.state.awaitingApproval).toBe(true);

		const approved = await controller.approvePending("review-job", true);
		expect(approved.ok).toBe(true);
		expect(approved.dispatched).toBe(true);
		expect(seenModes).toEqual(["write"]);

		// Single-run token consumed
		const secondApprove = await controller.approvePending("review-job", true);
		expect(secondApprove.dispatched).toBe(false);
		expect(secondApprove.reason).toBe("no-pending-approval");

		// Turbo blocked when operator setting is false
		const turboDenied = await controller.triggerNow("turbo-job", true);
		expect(turboDenied.dispatched).toBe(false);
		expect(turboDenied.reason).toBe("turbo-disabled-by-policy");
	});

	it("verifies trusted workflow paths against SHA-256 trust store and extracts cost from JSON output", async () => {
		const root = await makeTempDir();
		const cwd = path.join(root, "repo");
		const agentDir = path.join(root, "agent");
		await fs.mkdir(cwd, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });

		const scriptPath = path.join(cwd, "check.ts");
		await Bun.write(scriptPath, "console.log('ok');\n");
		const outsidePath = path.join(root, "outside.ts");
		await Bun.write(outsidePath, "console.log('evil');\n");

		await expect(verifyTrustedWorkflowPath(cwd, "../outside.ts", agentDir)).rejects.toThrow(/escapes/);
		await expect(verifyTrustedWorkflowPath(cwd, "check.ts", agentDir)).rejects.toThrow(/not trusted/);

		const hash = new Bun.CryptoHasher("sha256").update(await Bun.file(scriptPath).arrayBuffer()).digest("hex");
		await Bun.write(
			path.join(agentDir, "trusted-scripts.json"),
			JSON.stringify({
				version: 1,
				entries: {
					[`${cwd}\0check.ts`]: {
						repoRoot: cwd,
						relativePath: "check.ts",
						sha256: hash,
						trustedAt: Date.now(),
						trustedBy: "explicit",
					},
				},
			}),
		);

		expect(await verifyTrustedWorkflowPath(cwd, "check.ts", agentDir)).toBe(scriptPath);

		// 1-byte tamper fails closed
		await Bun.write(scriptPath, "console.log('tampered');\n");
		await expect(verifyTrustedWorkflowPath(cwd, "check.ts", agentDir)).rejects.toThrow(/hash has changed/);

		const ndjson = [
			JSON.stringify({ type: "message_end", message: { role: "assistant", usage: { cost: { total: 0.0125 } } } }),
			JSON.stringify({ type: "message_end", message: { role: "assistant", usage: { cost: { total: 0.0075 } } } }),
			JSON.stringify({ type: "agent_end", messages: [{ role: "assistant", usage: { cost: { total: 0.02 } } }] }),
		].join("\n");
		expect(extractCostUsdFromJsonOutput(ndjson)).toBeCloseTo(0.02, 6);
	});

	it("respects getAgentDir() override in resolveAutomationsDir and supports module call() + CLI handler", async () => {
		restoreDirs = __saveDirsForTests();
		const isolatedDir = await makeTempDir();
		setAgentDir(path.join(isolatedDir, "agent"));
		expect(resolveAutomationsDir()).toBe(path.join(isolatedDir, "automations"));

		const automationsDir = resolveAutomationsDir();
		await writeAutomation(automationsDir, baseJob({ id: "cli-job", cwd: isolatedDir, approvalMode: "review" }));

		const { module, controller } = createSchedulerModule({
			automationsDir,
			stateDir: path.join(isolatedDir, "state"),
			allowTurbo: () => false,
			spawnRun: async () => ({ ok: true, costUsd: 0.005 }),
		});
		controllers.push(controller);
		const moduleContext = { stateDir: path.join(isolatedDir, "state") } as unknown as ModuleContext;
		await module.init?.(moduleContext);

		const fakeClient = {
			request: async (op: { op: string; jobId?: string; awaitCompletion?: boolean; limit?: number }) => {
				const method = op.op.replace("scheduler.", "");
				return module.call!(
					moduleContext,
					method,
					{ id: op.jobId, awaitCompletion: op.awaitCompletion, limit: op.limit },
					{
						connectionId: "cli",
						pid: process.pid,
						build: "test",
					},
					undefined,
				);
			},
		} as unknown as DaemonClient;

		const outputs: string[] = [];
		const errors: string[] = [];
		const codeList = await runAutomationsCommand(
			{ action: "list", flags: { json: true, wait: false, limit: 10 } },
			{
				connect: async () => fakeClient,
				close: async () => {},
				stdout: t => outputs.push(t),
				stderr: t => errors.push(t),
			},
		);
		expect(codeList).toBe(0);
		expect(JSON.parse(outputs.pop()!).jobs[0].config.id).toBe("cli-job");

		// `run` on review job transitions to awaitingApproval and returns exit 1 until approved
		const codeRun = await runAutomationsCommand(
			{ action: "run", id: "cli-job", flags: { json: false, wait: true, limit: 10 } },
			{
				connect: async () => fakeClient,
				close: async () => {},
				stdout: t => outputs.push(t),
				stderr: t => errors.push(t),
			},
		);
		expect(codeRun).toBe(1);

		const codeApprove = await runAutomationsCommand(
			{ action: "approve", id: "cli-job", flags: { json: true, wait: true, limit: 10 } },
			{
				connect: async () => fakeClient,
				close: async () => {},
				stdout: t => outputs.push(t),
				stderr: t => errors.push(t),
			},
		);
		expect(codeApprove).toBe(0);
		expect(JSON.parse(outputs.pop()!).record.costUsd).toBeCloseTo(0.005, 6);
		expect(errors).toEqual([]);
	});
});

describe("daemon scheduler IPC & keep-alive integration", () => {
	it("holds a persist scheduler unit when enabled jobs exist and exits idle once removed", async () => {
		const { daemon, conn } = await TestDaemon.start({
			env: { [DAEMON_IDLE_EXIT_GRACE_ENV]: "300" },
		});
		daemons.push(daemon);

		const automationsDir = path.join(daemon.root, "automations");
		const jobFile = await writeAutomation(
			automationsDir,
			baseJob({
				id: "daemon-job",
				cwd: daemon.root,
				schedule: { kind: "interval", everyMs: 3_600_000 },
				approvalMode: "review",
				preventSleep: true,
			}),
		);

		// Reload loads the job and acquires the persistent scheduler unit
		const reloaded = await conn.request({ op: "scheduler.reload" });
		expect(reloaded.enabledCount).toBe(1);
		expect(reloaded.jobs.map(j => j.config.id)).toEqual(["daemon-job"]);

		const units = (await conn.request({ op: "list", kind: SCHEDULER_KIND })).units;
		expect(units).toHaveLength(1);
		expect(units[0]).toMatchObject({
			kind: SCHEDULER_KIND,
			key: "scheduler",
			policy: { hold: "persist", survive: "none" },
		});

		// Close every client connection: daemon must stay alive past 300ms idle grace
		await conn.close();
		await Bun.sleep(550);
		expect(daemon.running).toBe(true);

		// Reconnect and exercise review -> approve/reset/history IPC round-trips
		const conn2 = await daemon.connect();
		const triggered = await conn2.request({ op: "scheduler.triggerNow", jobId: "daemon-job" });
		expect(triggered.dispatched).toBe(false);
		expect(triggered.reason).toBe("awaiting-approval");

		const reset = await conn2.request({ op: "scheduler.resetCircuit", jobId: "daemon-job" });
		expect(reset.job.state.circuitTripped).toBe(false);

		const history = await conn2.request({ op: "scheduler.history", jobId: "daemon-job", limit: 10 });
		expect(history.records).toEqual([]);

		// Trusted workflowPath execution through real defaultSpawnRun + PowerAssertion + approvePending IPC
		const workflowCwd = path.join(daemon.root, "wf-repo");
		const workflowScript = path.join(workflowCwd, "run.ts");
		await fs.mkdir(workflowCwd, { recursive: true });
		await Bun.write(
			workflowScript,
			'console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", usage: { cost: { total: 0.015 } } } }));\n',
		);
		const wfHash = new Bun.CryptoHasher("sha256").update(await Bun.file(workflowScript).arrayBuffer()).digest("hex");
		await Bun.write(
			path.join(daemon.root, "agent", "trusted-scripts.json"),
			JSON.stringify({
				version: 1,
				entries: {
					[`${workflowCwd}\0run.ts`]: {
						repoRoot: workflowCwd,
						relativePath: "run.ts",
						sha256: wfHash,
						trustedAt: Date.now(),
						trustedBy: "explicit",
					},
				},
			}),
		);
		const wfFile = await writeAutomation(automationsDir, {
			id: "wf-job",
			name: "Workflow Automation",
			enabled: true,
			cwd: workflowCwd,
			schedule: { kind: "interval", everyMs: 3_600_000 },
			workflowPath: "run.ts",
			approvalMode: "review",
			preventSleep: true,
		});
		await conn2.request({ op: "scheduler.reload" });
		const wfPending = await conn2.request({ op: "scheduler.triggerNow", jobId: "wf-job" });
		expect(wfPending.dispatched).toBe(false);
		expect(wfPending.reason).toBe("awaiting-approval");

		const wfApproved = await conn2.request({
			op: "scheduler.approvePending",
			jobId: "wf-job",
			awaitCompletion: true,
		});
		expect(wfApproved.ok).toBe(true);
		expect(wfApproved.dispatched).toBe(true);
		expect(wfApproved.record?.costUsd).toBeCloseTo(0.015, 6);
		expect((await conn2.request({ op: "scheduler.list" })).activeAssertionCount).toBe(0);

		// Remove jobs and reload -> scheduler unit stops and daemon idle-exits
		await fs.rm(wfFile, { force: true });
		await fs.rm(jobFile, { force: true });
		const afterClear = await conn2.request({ op: "scheduler.reload" });
		expect(afterClear.enabledCount).toBe(0);
		await conn2.close();

		const exited = await Promise.race([daemon.exited.then(() => true), Bun.sleep(10_000).then(() => false)]);
		expect(exited).toBe(true);
	}, 30_000);

	it("blocks dispatch before execution when maxCostUsd is 0 or totalCostUsd already meets maxCostUsd", async () => {
		const root = await makeTempDir();
		const cwd = path.join(root, "repo");
		const automationsDir = path.join(root, "automations");
		await fs.mkdir(cwd, { recursive: true });
		await fs.mkdir(automationsDir, { recursive: true });

		const zeroBudgetJob = validateAutomationJobConfig(baseJob({ id: "zero-cost", cwd, maxCostUsd: 0 }));
		const initialZero = createInitialJobState(zeroBudgetJob, 10_000);

		const onWake = stepJobState(zeroBudgetJob, initialZero, { type: "wake", nowMs: 70_000 });
		expect(onWake.dispatch).toBeUndefined();
		expect(onWake.rejectedReason).toBe("circuit-tripped");
		expect(onWake.state.circuitTripped).toBe(true);
		expect(onWake.state.tripReason).toBe("max-cost");

		const onTick = stepJobState(zeroBudgetJob, initialZero, { type: "tick", nowMs: 70_000 });
		expect(onTick.dispatch).toBeUndefined();
		expect(onTick.rejectedReason).toBe("circuit-tripped");
		expect(onTick.state.circuitTripped).toBe(true);
		expect(onTick.state.tripReason).toBe("max-cost");

		const onTrigger = stepJobState(zeroBudgetJob, initialZero, { type: "triggerNow", nowMs: 10_000 });
		expect(onTrigger.dispatch).toBeUndefined();
		expect(onTrigger.rejectedReason).toBe("circuit-tripped");
		expect(onTrigger.state.circuitTripped).toBe(true);
		expect(onTrigger.state.tripReason).toBe("max-cost");

		// Review job already at maxCostUsd must also block on approve before dispatch
		const capJob = validateAutomationJobConfig(
			baseJob({ id: "cap-review", cwd, approvalMode: "review", maxCostUsd: 1.5 }),
		);
		const cappedPendingState = {
			...createInitialJobState(capJob, 10_000),
			totalCostUsd: 1.5,
			awaitingApproval: true,
			pendingApprovalTriggerAtMs: 10_000,
		};
		const onApprove = stepJobState(capJob, cappedPendingState, { type: "approve", nowMs: 10_500 });
		expect(onApprove.dispatch).toBeUndefined();
		expect(onApprove.rejectedReason).toBe("circuit-tripped");
		expect(onApprove.state.circuitTripped).toBe(true);
		expect(onApprove.state.tripReason).toBe("max-cost");

		await writeAutomation(automationsDir, zeroBudgetJob);
		let spawnCalls = 0;
		const controller = new SchedulerController({
			automationsDir,
			stateDir: path.join(root, "state"),
			spawnRun: async () => {
				spawnCalls += 1;
				return { ok: true, costUsd: 0 };
			},
		});
		controllers.push(controller);
		await controller.init();

		const res = await controller.triggerNow("zero-cost", true);
		expect(res.dispatched).toBe(false);
		expect(res.reason).toBe("circuit-tripped");
		expect(res.job.state.circuitTripped).toBe(true);
		expect(res.job.state.tripReason).toBe("max-cost");
		expect(spawnCalls).toBe(0);
	});

	it("purges a job deleted while running without re-arming and clears awaitingApproval when review switches to auto", async () => {
		const root = await makeTempDir();
		const cwd = path.join(root, "repo");
		const automationsDir = path.join(root, "automations");
		await fs.mkdir(cwd, { recursive: true });
		await fs.mkdir(automationsDir, { recursive: true });

		// Pure state reconciliation check: review -> auto clears awaitingApproval
		const reviewJob = validateAutomationJobConfig(baseJob({ id: "mode-flip", cwd, approvalMode: "review" }));
		const autoJob = validateAutomationJobConfig(baseJob({ id: "mode-flip", cwd, approvalMode: "auto" }));
		const pendingState = {
			...createInitialJobState(reviewJob, 1_000),
			awaitingApproval: true,
			pendingApprovalTriggerAtMs: 1_000,
		};
		const reconciled = reconcileJobState(autoJob, pendingState, 2_000);
		expect(reconciled.awaitingApproval).toBe(false);
		expect(reconciled.pendingApprovalTriggerAtMs).toBeUndefined();

		const jobFile = await writeAutomation(
			automationsDir,
			baseJob({ id: "ephemeral-running", cwd, schedule: { kind: "interval", everyMs: 25 } }),
		);
		await writeAutomation(automationsDir, reviewJob);

		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let ephemeralRuns = 0;
		let modeFlipRuns = 0;
		const controller = new SchedulerController({
			automationsDir,
			stateDir: path.join(root, "state"),
			spawnRun: async params => {
				if (params.job.id === "ephemeral-running") {
					ephemeralRuns += 1;
					started.resolve();
					await release.promise;
					return { ok: true, costUsd: 0 };
				}
				if (params.job.id === "mode-flip") {
					modeFlipRuns += 1;
				}
				return { ok: true, costUsd: 0 };
			},
		});
		controllers.push(controller);
		await controller.init();

		const reviewTrigger = await controller.triggerNow("mode-flip", true);
		expect(reviewTrigger.job.state.awaitingApproval).toBe(true);

		// Switch review -> auto and reload: awaitingApproval clears and triggerNow dispatches
		await writeAutomation(automationsDir, autoJob);
		const reloadedAuto = await controller.reload();
		const flipped = reloadedAuto.jobs.find(j => j.config.id === "mode-flip");
		expect(flipped?.state.awaitingApproval).toBe(false);
		expect(flipped?.state.pendingApprovalTriggerAtMs).toBeUndefined();
		const autoTrigger = await controller.triggerNow("mode-flip", true);
		expect(autoTrigger.dispatched).toBe(true);
		expect(modeFlipRuns).toBe(1);

		// Start ephemeral job, delete its file while running, reload, then finish run
		const inFlight = controller.triggerNow("ephemeral-running", true);
		await started.promise;
		await fs.rm(jobFile, { force: true });
		await controller.reload();
		release.resolve();
		await inFlight;

		// Deleted job must be purged and must never re-arm or run again
		await Bun.sleep(80);
		expect(ephemeralRuns).toBe(1);
		expect(controller.list().jobs.some(j => j.config.id === "ephemeral-running")).toBe(false);
	});

	it("routes workflowPath via automations exec-workflow and propagates OMP_CODING_AGENT_DIR and PI_CODING_AGENT_DIR", async () => {
		const root = await makeTempDir();
		const cwd = path.join(root, "repo");
		const agentDir = path.join(root, "agent");
		await fs.mkdir(cwd, { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });

		const workflowFile = path.join(cwd, "workflow.ts");
		await Bun.write(workflowFile, "console.log('wf-hello');\n");
		const wfJob = validateAutomationJobConfig({
			id: "wf-spec-job",
			name: "Workflow Spec",
			enabled: true,
			cwd,
			schedule: { kind: "interval", everyMs: 60_000 },
			workflowPath: "workflow.ts",
			approvalMode: "auto",
		});

		const spec = buildAutomationSpawnSpec({
			job: wfJob,
			cliApprovalMode: "write",
			trustedWorkflowPath: workflowFile,
			agentDir,
		});
		const execIdx = spec.args.indexOf("exec-workflow");
		expect(execIdx).toBeGreaterThan(0);
		expect(spec.args[execIdx - 1]).toBe("automations");
		expect(spec.args[execIdx + 1]).toBe(workflowFile);
		expect(spec.env.OMP_CODING_AGENT_DIR).toBe(agentDir);
		expect(spec.env.PI_CODING_AGENT_DIR).toBe(agentDir);

		const stdout: string[] = [];
		const stderr: string[] = [];
		const code = await runAutomationsCommand(
			{ action: "exec-workflow", id: workflowFile, flags: { json: false, wait: false, limit: 20 } },
			{ stdout: text => stdout.push(text), stderr: text => stderr.push(text) },
		);
		expect(stderr).toEqual([]);
		expect(code).toBe(0);
		expect(stdout.join("\n")).toContain("wf-hello");
	}, 20_000);
});
