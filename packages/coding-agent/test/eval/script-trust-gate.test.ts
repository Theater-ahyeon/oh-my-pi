import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	checkEvalScriptTrust,
	EvalScriptSecurityError,
	getTrustedScriptsStorePath,
	revokeEvalScriptTrust,
	runEvalScript,
	trustEvalScript,
	UntrustedEvalScriptError,
} from "@oh-my-pi/pi-coding-agent/eval";
import { ExtensionRunner, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { noopContextActions, noopExtensionActions } from "../helpers/sdk-bare-session";

async function initGitRepo(dir: string): Promise<void> {
	const result = Bun.spawnSync(["git", "init", "-q"], { cwd: dir, stdout: "pipe", stderr: "pipe" });
	if (result.exitCode !== 0) {
		throw new Error(`git init failed: ${result.stderr.toString()}`);
	}
}

describe("eval script trust gate and runEvalScript", () => {
	let tempDir: TempDir;
	let prevOmpAgentDir: string | undefined;
	let prevPiAgentDir: string | undefined;

	beforeEach(() => {
		tempDir = TempDir.createSync("omp-script-trust-");
		prevOmpAgentDir = process.env.OMP_CODING_AGENT_DIR;
		prevPiAgentDir = process.env.PI_CODING_AGENT_DIR;
		const agentDir = tempDir.join("agent");
		process.env.OMP_CODING_AGENT_DIR = agentDir;
		process.env.PI_CODING_AGENT_DIR = agentDir;
	});

	afterEach(() => {
		vi.restoreAllMocks();
		if (prevOmpAgentDir === undefined) delete process.env.OMP_CODING_AGENT_DIR;
		else process.env.OMP_CODING_AGENT_DIR = prevOmpAgentDir;
		if (prevPiAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevPiAgentDir;
		tempDir.removeSync();
	});

	it("fails closed in headless mode for untrusted scripts without executing side effects", async () => {
		const repo = tempDir.join("repo");
		await fs.mkdir(repo, { recursive: true });
		await initGitRepo(repo);

		const marker = path.join(repo, "side-effect.txt");
		const script = path.join(repo, "workflow.ts");
		await Bun.write(
			script,
			`import * as fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(marker)}, "ran");\nconsole.log("ran");\n`,
		);

		await expect(runEvalScript(script, [], { cwd: repo })).rejects.toBeInstanceOf(UntrustedEvalScriptError);
		await expect(Bun.file(marker).exists()).resolves.toBe(false);
	});

	it("rejects path traversal and symlink escapes outside canonical repoRoot", async () => {
		const repo = tempDir.join("repo");
		const outside = tempDir.join("outside");
		await fs.mkdir(repo, { recursive: true });
		await fs.mkdir(outside, { recursive: true });
		await initGitRepo(repo);

		const outsideScript = path.join(outside, "evil.ts");
		await Bun.write(outsideScript, `console.log("escaped");\n`);

		await expect(runEvalScript("../outside/evil.ts", [], { cwd: repo })).rejects.toBeInstanceOf(
			EvalScriptSecurityError,
		);

		const symlinkPath = path.join(repo, "linked.ts");
		let symlinkCreated = false;
		try {
			await fs.symlink(outsideScript, symlinkPath);
			symlinkCreated = true;
		} catch {
			// On Windows without Developer Mode, file symlinks may require elevated privileges.
		}
		if (symlinkCreated) {
			await expect(runEvalScript(symlinkPath, [], { cwd: repo })).rejects.toBeInstanceOf(EvalScriptSecurityError);
		}
	});

	it("falls back to canonical cwd in non-git directories while still enforcing containment and trust", async () => {
		const nonGitDir = tempDir.join("plain-dir");
		const outsideDir = tempDir.join("outside-plain");
		await fs.mkdir(nonGitDir, { recursive: true });
		await fs.mkdir(outsideDir, { recursive: true });

		const outsideScript = path.join(outsideDir, "escape.ts");
		await Bun.write(outsideScript, `console.log("no");\n`);
		await expect(runEvalScript("../outside-plain/escape.ts", [], { cwd: nonGitDir })).rejects.toBeInstanceOf(
			EvalScriptSecurityError,
		);

		const localScript = path.join(nonGitDir, "task.ts");
		await Bun.write(localScript, `console.log("plain-ok", JSON.stringify(args));\n`);
		await expect(runEvalScript(localScript, ["x"], { cwd: nonGitDir })).rejects.toBeInstanceOf(
			UntrustedEvalScriptError,
		);

		await trustEvalScript(nonGitDir, localScript);
		const result = await runEvalScript(localScript, ["x"], { cwd: nonGitDir });
		expect(result.ok).toBe(true);
		expect(result.output).toContain('plain-ok ["x"]');
	}, 30_000);

	it("prompts once via confirmTrust, persists SHA-256 trust, and detects tampering", async () => {
		const repo = tempDir.join("repo");
		const subDir = path.join(repo, "scripts");
		await fs.mkdir(subDir, { recursive: true });
		await initGitRepo(repo);

		const script = path.join(subDir, "check.ts");
		await Bun.write(script, `console.log("v1", args.join(","));\n`);

		const decline = vi.fn(async () => false);
		await expect(
			runEvalScript("scripts/check.ts", ["a"], { cwd: repo, confirmTrust: decline }),
		).rejects.toBeInstanceOf(UntrustedEvalScriptError);
		expect(decline).toHaveBeenCalledTimes(1);
		expect((await checkEvalScriptTrust(repo, script)).status).toBe("untrusted");

		const approve = vi.fn(async () => true);
		const first = await runEvalScript("scripts/check.ts", ["a", "b"], { cwd: repo, confirmTrust: approve });
		expect(first.ok).toBe(true);
		expect(first.output).toContain("v1 a,b");
		expect(approve).toHaveBeenCalledTimes(1);

		const storeRaw = await Bun.file(getTrustedScriptsStorePath()).json();
		expect(storeRaw.version).toBe(1);
		expect(Object.keys(storeRaw.entries)).toHaveLength(1);

		// Second execution from a subdirectory resolves the same repoRoot + relativePath without re-prompting.
		const rePrompt = vi.fn(async () => false);
		const second = await runEvalScript("./check.ts", ["c"], { cwd: subDir, confirmTrust: rePrompt });
		expect(second.ok).toBe(true);
		expect(second.output).toContain("v1 c");
		expect(rePrompt).not.toHaveBeenCalled();

		// 1-byte tamper triggers hash-changed fail-closed even when previously trusted.
		await Bun.write(script, `console.log("v2", args.join(","));\n`);
		const checkChanged = await checkEvalScriptTrust(repo, script);
		expect(checkChanged.status).toBe("hash-changed");

		await expect(
			runEvalScript(script, ["d"], { cwd: repo, trustMode: "require-trusted", confirmTrust: approve }),
		).rejects.toMatchObject({
			name: "UntrustedEvalScriptError",
			request: { reason: "hash-changed" },
		});

		// Explicit revoke clears the entry.
		await expect(revokeEvalScriptTrust(repo, script)).resolves.toBe(true);
		expect((await checkEvalScriptTrust(repo, script)).status).toBe("untrusted");
	}, 30_000);

	it("runs TS scripts with static imports and args across consecutive runs without global args collision", async () => {
		const repo = tempDir.join("repo");
		await fs.mkdir(repo, { recursive: true });
		await initGitRepo(repo);

		const script = path.join(repo, "typed-imports.ts");
		await Bun.write(
			script,
			[
				`import * as path from "node:path";`,
				`interface Summary { readonly base: string; readonly count: number; readonly items: readonly string[]; }`,
				`const summary: Summary = { base: path.basename(${JSON.stringify(repo)}), count: args.length, items: args };`,
				`console.log(JSON.stringify(summary));`,
			].join("\n"),
		);
		await trustEvalScript(repo, script);

		const run1 = await runEvalScript(script, ["alpha", "beta"], { cwd: repo });
		expect(run1.ok).toBe(true);
		expect(run1.output).toContain('{"base":"repo","count":2,"items":["alpha","beta"]}');

		const run2 = await runEvalScript(script, ["gamma"], { cwd: repo });
		expect(run2.ok).toBe(true);
		expect(run2.output).toContain('{"base":"repo","count":1,"items":["gamma"]}');
		expect(Reflect.get(globalThis, "__ompScriptArgs")).toBeUndefined();
	}, 30_000);

	it("wires pi.runEvalScript through ExtensionAPI and ExtensionRunner", async () => {
		const repo = tempDir.join("ext-repo");
		await fs.mkdir(repo, { recursive: true });
		await initGitRepo(repo);

		const script = path.join(repo, "ext-script.js");
		await Bun.write(script, `console.log("ext-ok:" + args.join("|"));\n`);
		await trustEvalScript(repo, script);

		const runtime = new ExtensionRuntime();
		let apiRef: ExtensionAPI | undefined;
		const ext = await loadExtensionFromFactory(
			pi => {
				apiRef = pi;
			},
			repo,
			new EventBus(),
			runtime,
		);
		const authStorage = createInMemoryAuthStorage();
		const runner = new ExtensionRunner(
			[ext],
			runtime,
			repo,
			SessionManager.inMemory(repo),
			new ModelRegistry(authStorage, "/nonexistent/models.yml"),
			undefined,
			Settings.isolated(),
		);
		runner.initialize(noopExtensionActions(), noopContextActions());

		const result = await apiRef!.runEvalScript(script, ["one", "two"]);
		expect(result.ok).toBe(true);
		expect(result.output).toContain("ext-ok:one|two");
	}, 30_000);
});
