/**
 * Manage scheduled daemon automations (`~/.omp/automations/*.json`).
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getAgentDir, getModelDbPath } from "@oh-my-pi/pi-utils";
import { Args, Command, Flags } from "@oh-my-pi/pi-utils/cli";
import { AsyncJobManager } from "../async";
import { automationsHelp as commandHelp } from "../cli/command-help";
import { ModelRegistry } from "../config/model-registry";
import { Settings } from "../config/settings";
import {
	closeDaemonClient,
	daemonClient,
	schedulerApprovePending,
	schedulerHistory,
	schedulerList,
	schedulerReload,
	schedulerResetCircuit,
	schedulerTriggerNow,
} from "../daemon/client";
import type { DaemonClient, SchedulerJobSnapshot, SchedulerListResult } from "../daemon/protocol";
import { disposeAllVmContexts } from "../eval/js/context-manager";
import { executeJs } from "../eval/js/executor";
import { disposeAllKernelSessions, executePython } from "../eval/py/executor";
import { AgentRegistry } from "../registry/agent-registry";
import { discoverAuthStorage } from "../session/auth-broker-config";
import { SessionManager } from "../session/session-manager";
import { AgentOutputManager } from "../task/output-manager";
import type { ToolSession } from "../tools";

export type AutomationsAction = "list" | "approve" | "reset" | "run" | "reload" | "history" | "exec-workflow";

const ACTIONS: AutomationsAction[] = ["list", "approve", "reset", "run", "reload", "history", "exec-workflow"];

export interface AutomationsCommandArgs {
	action: AutomationsAction;
	id?: string;
	flags: {
		json: boolean;
		wait: boolean;
		limit: number;
	};
}

export interface AutomationsCommandDeps {
	connect?: () => Promise<DaemonClient>;
	close?: () => Promise<void>;
	stdout?: (text: string) => void;
	stderr?: (text: string) => void;
}

function formatSchedule(job: SchedulerJobSnapshot): string {
	const { schedule } = job.config;
	switch (schedule.kind) {
		case "interval":
			return `interval:${schedule.everyMs}ms`;
		case "cron":
			return `cron:${schedule.expr}`;
		case "once":
			return `once:${new Date(schedule.runAtMs).toISOString()}`;
	}
}

function formatStatus(job: SchedulerJobSnapshot): string {
	const flags: string[] = [];
	flags.push(job.config.enabled ? "enabled" : "disabled");
	if (job.state.running) flags.push("running");
	if (job.state.awaitingApproval) flags.push("awaiting-approval");
	if (job.state.circuitTripped) flags.push(`circuit-tripped:${job.state.tripReason ?? "unknown"}`);
	if (job.powerAssertionActive) flags.push("power-assertion");
	return flags.join(",");
}

function formatListText(result: SchedulerListResult): string {
	const lines: string[] = [
		`Automations dir: ${result.automationsDir}`,
		`Enabled: ${result.enabledCount}/${result.jobs.length}  Active power assertions: ${result.activeAssertionCount}`,
	];
	if (result.jobs.length === 0) {
		lines.push("No automations configured.");
	} else {
		for (const job of result.jobs) {
			const next = job.state.nextRunAtMs ? new Date(job.state.nextRunAtMs).toISOString() : "-";
			lines.push(
				`  ${job.config.id}  [${job.config.approvalMode}]  ${formatSchedule(job)}  status=${formatStatus(job)}  next=${next}  cost=$${job.state.totalCostUsd.toFixed(4)}`,
			);
		}
	}
	if (result.errors.length > 0) {
		lines.push("Load errors:");
		for (const err of result.errors) {
			lines.push(`  ${err.file}: ${err.error}`);
		}
	}
	return lines.join("\n");
}

export async function runWorkflowFile(
	workflowPath: string | undefined,
	io: { stdout: (text: string) => void; stderr: (text: string) => void },
): Promise<number> {
	if (!workflowPath) {
		io.stderr('Action "exec-workflow" requires a workflow file path.');
		return 1;
	}
	const cwd = process.cwd();
	const resolvedPath = path.resolve(cwd, workflowPath);
	let code: string;
	try {
		code = await fs.readFile(resolvedPath, "utf8");
	} catch (error) {
		io.stderr(
			`Failed to read workflow file "${resolvedPath}": ${error instanceof Error ? error.message : String(error)}`,
		);
		return 1;
	}

	const controller = new AbortController();
	const onSignal = () => {
		controller.abort(new Error("Workflow interrupted"));
	};
	process.on("SIGINT", onSignal);
	process.on("SIGTERM", onSignal);

	const agentDir = getAgentDir();
	const settings = await Settings.init({ cwd, agentDir });
	const authStorage = await discoverAuthStorage(agentDir);
	const modelRegistry = new ModelRegistry(authStorage, path.join(agentDir, "models.yml"), {
		settings,
		cacheDbPath: getModelDbPath(agentDir),
	});
	const sessionManager = SessionManager.inMemory(cwd);
	const asyncJobManager = new AsyncJobManager({
		onJobComplete: async () => undefined,
	});
	const agentOutputManager = new AgentOutputManager(() => sessionManager.getArtifactsDir(), {
		settings,
		sessionStorage: sessionManager.getStorage(),
		getSessionFile: () => sessionManager.getSessionFile(),
	});
	try {
		const sessionId = sessionManager.getSessionId() || `automation-${crypto.randomUUID()}`;
		const activeModel = modelRegistry.getAvailable()[0];
		const activeModelString = activeModel ? `${activeModel.provider}/${activeModel.id}` : undefined;
		const toolSession: ToolSession = {
			cwd,
			hasUI: false,
			settings,
			sessionManager,
			modelRegistry,
			authStorage,
			asyncJobManager,
			agentOutputManager,
			agentRegistry: AgentRegistry.global(),
			getSessionFile: () => sessionManager.getSessionFile() ?? null,
			getSessionSpawns: () => "*",
			getSessionId: () => sessionManager.getSessionId() ?? null,
			getEvalSessionId: () => sessionId,
			getArtifactsDir: () => sessionManager.getArtifactsDir(),
			getActiveModel: () => activeModel,
			getModelString: () => activeModelString,
			getActiveModelString: () => activeModelString,
			recordEvalSubagentUsage: output => sessionManager.recordEvalSubagentOutput(output),
			getUsageStatistics: () => sessionManager.getUsageStatistics(),
		};

		const ext = path.extname(resolvedPath).toLowerCase();
		const result =
			ext === ".py"
				? await executePython(code, {
						cwd,
						filename: resolvedPath,
						sessionId,
						settings,
						toolSession,
						kernelMode: "per-call",
						signal: controller.signal,
					})
				: await executeJs(code, {
						cwd,
						filename: resolvedPath,
						sessionId,
						session: toolSession,
						reset: true,
						signal: controller.signal,
					});

		if (result.output) {
			io.stdout(result.output.replace(/\r?\n$/, ""));
		}
		if (result.cancelled) {
			return 1;
		}
		return result.exitCode ?? 0;
	} catch (error) {
		io.stderr(error instanceof Error ? error.message : String(error));
		return 1;
	} finally {
		process.off("SIGINT", onSignal);
		process.off("SIGTERM", onSignal);
		await disposeAllVmContexts().catch(() => undefined);
		await disposeAllKernelSessions().catch(() => undefined);
		await asyncJobManager.dispose().catch(() => undefined);
		authStorage.close();
	}
}

export async function runAutomationsCommand(
	cmd: AutomationsCommandArgs,
	deps: AutomationsCommandDeps = {},
): Promise<number> {
	const connect = deps.connect ?? (() => daemonClient());
	const close = deps.close ?? (() => closeDaemonClient());
	const stdout = deps.stdout ?? (text => console.log(text));
	const stderr = deps.stderr ?? (text => console.error(text));

	if (cmd.action === "exec-workflow") {
		return await runWorkflowFile(cmd.id, { stdout, stderr });
	}

	if ((cmd.action === "approve" || cmd.action === "reset" || cmd.action === "run") && !cmd.id) {
		stderr(`Action "${cmd.action}" requires an automation id.`);
		return 1;
	}

	try {
		const client = await connect();
		switch (cmd.action) {
			case "list": {
				const result = await schedulerList(client);
				stdout(cmd.flags.json ? JSON.stringify(result, null, 2) : formatListText(result));
				return 0;
			}
			case "reload": {
				const result = await schedulerReload(client);
				stdout(cmd.flags.json ? JSON.stringify(result, null, 2) : formatListText(result));
				return result.errors.length > 0 ? 1 : 0;
			}
			case "approve": {
				const result = await schedulerApprovePending(client, cmd.id!, { awaitCompletion: cmd.flags.wait });
				stdout(
					cmd.flags.json
						? JSON.stringify(result, null, 2)
						: result.dispatched
							? `Approved and dispatched ${cmd.id}`
							: `Approval rejected for ${cmd.id}: ${result.reason ?? "rejected"}`,
				);
				return result.ok ? 0 : 1;
			}
			case "run": {
				const result = await schedulerTriggerNow(client, cmd.id!, { awaitCompletion: cmd.flags.wait });
				stdout(
					cmd.flags.json
						? JSON.stringify(result, null, 2)
						: result.dispatched
							? `Triggered ${cmd.id}`
							: `Did not dispatch ${cmd.id}: ${result.reason ?? "rejected"}`,
				);
				return result.ok ? 0 : 1;
			}
			case "reset": {
				const result = await schedulerResetCircuit(client, cmd.id!);
				stdout(
					cmd.flags.json ? JSON.stringify(result, null, 2) : `Reset circuit breaker for ${result.job.config.id}`,
				);
				return 0;
			}
			case "history": {
				const result = await schedulerHistory(client, { id: cmd.id, limit: cmd.flags.limit });
				if (cmd.flags.json) {
					stdout(JSON.stringify(result, null, 2));
				} else if (result.records.length === 0) {
					stdout("No automation runs recorded.");
				} else {
					const lines = result.records.map(
						record =>
							`${new Date(record.startedAtMs).toISOString()}  ${record.jobId}  trigger=${record.trigger}  ok=${record.ok}  cost=$${record.costUsd.toFixed(4)}${record.error ? `  error=${record.error}` : ""}`,
					);
					stdout(lines.join("\n"));
				}
				return 0;
			}
		}
	} catch (error) {
		stderr(error instanceof Error ? error.message : String(error));
		return 1;
	} finally {
		await close();
	}
}

export default class Automations extends Command {
	static description = commandHelp.description;

	static args = {
		action: Args.string({
			description: "list (default), approve, reset, run, reload, or history",
			required: false,
			options: ACTIONS,
		}),
		id: Args.string({
			description: "Automation id (required for approve, reset, and run)",
			required: false,
		}),
	};

	static flags = {
		json: Flags.boolean({ char: "j", description: "Emit machine-readable JSON", default: false }),
		wait: Flags.boolean({ char: "w", description: "Wait for run completion (run, approve)", default: false }),
		limit: Flags.integer({ char: "n", description: "Maximum history records to return", default: 20 }),
	};

	static examples = [
		"omp automations",
		"omp automations list --json",
		"omp automations approve daily-audit",
		"omp automations reset daily-audit",
		"omp automations run daily-audit --wait",
		"omp automations reload",
		"omp automations history daily-audit",
	];

	async run(): Promise<void> {
		const { args, flags } = await this.parse(Automations);
		const action = (args.action ?? "list") as AutomationsAction;
		const code = await runAutomationsCommand({
			action,
			id: args.id,
			flags: {
				json: flags.json ?? false,
				wait: flags.wait ?? false,
				limit: flags.limit ?? 20,
			},
		});
		if (code !== 0) process.exitCode = code;
	}
}
