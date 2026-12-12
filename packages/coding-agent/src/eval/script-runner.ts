import * as path from "node:path";
import { Settings } from "../config/settings";
import type { ToolSession } from "../tools";
import type { EvalCellResult } from "./executor-base";
import { resetVmContext } from "./js/context-manager";
import { executeJs } from "./js/executor";
import { rewriteImports, stripTypeScriptSyntax } from "./js/shared/rewrite-imports";
import { executePython } from "./py/executor";
import { type EvalScriptLanguage, type EvalScriptTrustRequest, verifyAndAuthorizeEvalScript } from "./trust-store";

export interface RunEvalScriptOptions {
	readonly cwd?: string;
	readonly language?: EvalScriptLanguage;
	readonly timeoutMs?: number;
	readonly signal?: AbortSignal;
	readonly trustMode?: "prompt" | "require-trusted";
	readonly confirmTrust?: (request: EvalScriptTrustRequest) => Promise<boolean>;
}

export interface RunEvalScriptResult {
	readonly ok: boolean;
	readonly output: string;
	readonly exitCode: number;
	readonly cancelled: boolean;
	readonly displayOutputs?: readonly unknown[];
	readonly durationMs: number;
	readonly sha256: string;
}

function inferScriptLanguage(filePath: string, explicit?: EvalScriptLanguage): EvalScriptLanguage {
	if (explicit) return explicit;
	const ext = path.extname(filePath).toLowerCase();
	switch (ext) {
		case ".py":
			return "python";
		case ".ts":
		case ".mts":
		case ".cts":
		case ".tsx":
			return "ts";
		case ".js":
		case ".mjs":
		case ".cjs":
		case ".jsx":
			return "js";
		default:
			throw new Error(`Unsupported eval script extension "${ext || "<none>"}"; specify options.language.`);
	}
}

function createMinimalToolSession(cwd: string): ToolSession {
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated(),
	};
}

function stripLeadingShebang(source: string): string {
	return source.startsWith("#!") ? source.replace(/^#![^\r\n]*\r?\n?/, "") : source;
}

async function buildJsScriptCell(rawSource: string, language: "js" | "ts", args: readonly string[]): Promise<string> {
	const withoutShebang = stripLeadingShebang(rawSource);
	const stripped = stripTypeScriptSyntax(withoutShebang, { force: language === "ts" });
	const rewritten = await rewriteImports(stripped);
	const serializedArgs = JSON.stringify([...args]);
	return [
		`globalThis.__ompScriptArgs = Object.freeze(${serializedArgs});`,
		`try {`,
		`\tawait (async (args) => {`,
		rewritten,
		`\t})(globalThis.__ompScriptArgs);`,
		`} finally {`,
		`\tdelete globalThis.__ompScriptArgs;`,
		`}`,
	].join("\n");
}

function buildPythonScriptCell(rawSource: string, scriptPath: string, args: readonly string[]): string {
	const sourceLiteral = JSON.stringify(rawSource);
	const pathLiteral = JSON.stringify(scriptPath);
	const argsLiteral = JSON.stringify([...args]);
	return [
		`import sys as _omp_sys`,
		`_omp_prev_argv = list(_omp_sys.argv)`,
		`_omp_sys.argv = [${pathLiteral}, *${argsLiteral}]`,
		`try:`,
		`\t_omp_ns = dict(globals())`,
		`\t_omp_ns["__name__"] = "__main__"`,
		`\t_omp_ns["__file__"] = ${pathLiteral}`,
		`\t_omp_ns["args"] = ${argsLiteral}`,
		`\texec(compile(${sourceLiteral}, ${pathLiteral}, "exec"), _omp_ns)`,
		`finally:`,
		`\t_omp_sys.argv = _omp_prev_argv`,
		`\tdel _omp_sys, _omp_prev_argv`,
	].join("\n");
}

function adaptCellResult(result: EvalCellResult, durationMs: number, sha256: string): RunEvalScriptResult {
	const exitCode = result.exitCode ?? (result.cancelled ? 130 : 0);
	return {
		ok: !result.cancelled && (result.exitCode ?? 0) === 0,
		output: result.output,
		exitCode,
		cancelled: result.cancelled,
		displayOutputs: result.displayOutputs,
		durationMs,
		sha256,
	};
}

export async function runEvalScript(
	scriptPath: string,
	args: readonly string[] = [],
	options?: RunEvalScriptOptions,
	toolSession?: ToolSession,
): Promise<RunEvalScriptResult> {
	const cwd = options?.cwd ?? toolSession?.cwd ?? process.cwd();
	const target = await verifyAndAuthorizeEvalScript(scriptPath, {
		cwd,
		trustMode: options?.trustMode,
		confirmTrust: options?.confirmTrust,
	});
	const language = inferScriptLanguage(target.absolutePath, options?.language);
	const rawSource = new TextDecoder().decode(target.bytes);
	const startedAt = Date.now();
	const session = toolSession
		? toolSession.cwd === cwd
			? toolSession
			: { ...toolSession, cwd }
		: createMinimalToolSession(cwd);

	if (language === "python") {
		const pythonCode = buildPythonScriptCell(rawSource, target.absolutePath, args);
		try {
			const cell = await executePython(pythonCode, {
				cwd,
				filename: target.absolutePath,
				timeoutMs: options?.timeoutMs,
				signal: options?.signal,
				kernelMode: "per-call",
				settings: session.settings,
				toolSession: session,
			});
			return adaptCellResult(cell, Date.now() - startedAt, target.sha256);
		} catch (error) {
			return {
				ok: false,
				output: error instanceof Error ? error.message : String(error),
				exitCode: 1,
				cancelled: options?.signal?.aborted === true,
				durationMs: Date.now() - startedAt,
				sha256: target.sha256,
			};
		}
	}

	const ephemeralSessionId = `eval-script:${crypto.randomUUID()}`;
	try {
		const jsCode = await buildJsScriptCell(rawSource, language, args);
		const cell = await executeJs(jsCode, {
			cwd,
			filename: target.absolutePath,
			timeoutMs: options?.timeoutMs,
			signal: options?.signal,
			sessionId: ephemeralSessionId,
			reset: true,
			session,
		});
		return adaptCellResult(cell, Date.now() - startedAt, target.sha256);
	} catch (error) {
		return {
			ok: false,
			output: error instanceof Error ? error.message : String(error),
			exitCode: 1,
			cancelled: options?.signal?.aborted === true,
			durationMs: Date.now() - startedAt,
			sha256: target.sha256,
		};
	} finally {
		await resetVmContext(ephemeralSessionId).catch(() => undefined);
	}
}
