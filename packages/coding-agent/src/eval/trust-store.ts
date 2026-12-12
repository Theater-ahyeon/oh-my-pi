import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { getAgentDir, isEnoent, isEnotdir, isRecord, logger } from "@oh-my-pi/pi-utils";

export type EvalScriptLanguage = "js" | "ts" | "python";

export interface EvalScriptTrustRequest {
	readonly repoRoot: string;
	readonly relativePath: string;
	readonly absolutePath: string;
	readonly sha256: string;
	readonly reason: "untrusted" | "hash-changed";
}

export interface TrustedScriptEntry {
	readonly repoRoot: string;
	readonly relativePath: string;
	readonly sha256: string;
	readonly trustedAt: number;
	readonly trustedBy: "interactive" | "explicit";
}

export interface TrustedScriptsStore {
	readonly version: 1;
	readonly entries: Record<string, TrustedScriptEntry>;
}

export interface ResolvedEvalScriptTarget {
	readonly repoRoot: string;
	readonly relativePath: string;
	readonly absolutePath: string;
	readonly sha256: string;
	readonly bytes: Uint8Array;
}

export interface EvalScriptTrustCheck {
	readonly status: "trusted" | "untrusted" | "hash-changed";
	readonly repoRoot: string;
	readonly relativePath: string;
	readonly absolutePath: string;
	readonly sha256: string;
	readonly bytes: Uint8Array;
	readonly entry?: TrustedScriptEntry;
}

export interface VerifyEvalScriptOptions {
	readonly cwd: string;
	readonly trustMode?: "prompt" | "require-trusted";
	readonly confirmTrust?: (request: EvalScriptTrustRequest) => Promise<boolean>;
}

export class EvalScriptSecurityError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "EvalScriptSecurityError";
	}
}

export class UntrustedEvalScriptError extends Error {
	readonly request: EvalScriptTrustRequest;

	constructor(request: EvalScriptTrustRequest, message?: string) {
		super(
			message ??
				(request.reason === "hash-changed"
					? `Eval script "${request.relativePath}" in "${request.repoRoot}" changed since it was trusted (sha256 ${request.sha256.slice(0, 16)}...)`
					: `Untrusted eval script "${request.relativePath}" in "${request.repoRoot}" (sha256 ${request.sha256.slice(0, 16)}...)`),
		);
		this.name = "UntrustedEvalScriptError";
		this.request = request;
	}
}

export function getTrustedScriptsStorePath(): string {
	const envOverride = process.env.OMP_CODING_AGENT_DIR?.trim() || process.env.PI_CODING_AGENT_DIR?.trim();
	const agentDir = envOverride ? path.resolve(envOverride) : getAgentDir();
	return path.join(agentDir, "trusted-scripts.json");
}

function emptyStore(): TrustedScriptsStore {
	return { version: 1, entries: {} };
}

function toStoreKey(repoRoot: string, relativePath: string): string {
	return `${repoRoot}\0${relativePath}`;
}

function toContainedRelativePath(root: string, target: string): string | null {
	const rel = path.relative(root, target);
	if (!rel || rel === "." || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
		return null;
	}
	return rel.split(path.sep).join("/");
}

function normalizeStore(raw: unknown): TrustedScriptsStore {
	if (!isRecord(raw) || raw.version !== 1 || !isRecord(raw.entries)) {
		return emptyStore();
	}
	const entries: Record<string, TrustedScriptEntry> = {};
	for (const [key, value] of Object.entries(raw.entries)) {
		if (!isRecord(value)) continue;
		if (
			typeof value.repoRoot !== "string" ||
			typeof value.relativePath !== "string" ||
			typeof value.sha256 !== "string" ||
			typeof value.trustedAt !== "number" ||
			(value.trustedBy !== "interactive" && value.trustedBy !== "explicit")
		) {
			continue;
		}
		entries[key] = {
			repoRoot: value.repoRoot,
			relativePath: value.relativePath,
			sha256: value.sha256,
			trustedAt: value.trustedAt,
			trustedBy: value.trustedBy,
		};
	}
	return { version: 1, entries };
}

let storeQueue: Promise<void> = Promise.resolve();

function withStoreLock<T>(task: () => Promise<T>): Promise<T> {
	const run = storeQueue.then(task, task);
	storeQueue = run.then(
		() => undefined,
		() => undefined,
	);
	return run;
}

async function readTrustedScriptsStore(storePath: string): Promise<TrustedScriptsStore> {
	try {
		const raw: unknown = await Bun.file(storePath).json();
		return normalizeStore(raw);
	} catch (error) {
		if (isEnoent(error)) return emptyStore();
		logger.warn("Failed to read trusted-scripts store; failing closed", {
			storePath,
			error: error instanceof Error ? error.message : String(error),
		});
		return emptyStore();
	}
}

async function writeTrustedScriptsStore(storePath: string, store: TrustedScriptsStore): Promise<void> {
	await Bun.write(storePath, `${JSON.stringify(store, null, 2)}\n`);
}

export async function resolveRepoRoot(cwd: string): Promise<string> {
	const canonicalCwd = await fs.realpath(path.resolve(cwd));
	const gitInfo = vcs.gitInfo(canonicalCwd);
	if (gitInfo?.repoRoot) {
		return await fs.realpath(gitInfo.repoRoot);
	}
	return canonicalCwd;
}

export function hashBytesSha256(bytes: Uint8Array): string {
	const hasher = new Bun.CryptoHasher("sha256");
	hasher.update(bytes);
	return hasher.digest("hex");
}

export async function resolveEvalScriptTarget(cwd: string, scriptPath: string): Promise<ResolvedEvalScriptTarget> {
	const repoRoot = await resolveRepoRoot(cwd);
	const canonicalCwd = await fs.realpath(path.resolve(cwd));
	const candidatePath = path.isAbsolute(scriptPath)
		? path.resolve(scriptPath)
		: path.resolve(canonicalCwd, scriptPath);

	let absolutePath: string;
	try {
		absolutePath = await fs.realpath(candidatePath);
	} catch (error) {
		if (isEnoent(error) || isEnotdir(error)) {
			if (toContainedRelativePath(repoRoot, candidatePath) === null) {
				throw new EvalScriptSecurityError(`Eval script path "${scriptPath}" resolves outside root "${repoRoot}".`);
			}
		}
		throw error;
	}

	const relativePath = toContainedRelativePath(repoRoot, absolutePath);
	if (relativePath === null) {
		throw new EvalScriptSecurityError(
			`Eval script path "${scriptPath}" resolves outside root "${repoRoot}" (${absolutePath}).`,
		);
	}

	const stat = await fs.stat(absolutePath);
	if (!stat.isFile()) {
		throw new EvalScriptSecurityError(`Eval script path "${scriptPath}" is not a regular file.`);
	}

	const bytes = await Bun.file(absolutePath).bytes();
	const sha256 = hashBytesSha256(bytes);
	return { repoRoot, relativePath, absolutePath, sha256, bytes };
}

export async function checkEvalScriptTrust(cwdOrRepoRoot: string, scriptPath: string): Promise<EvalScriptTrustCheck> {
	const target = await resolveEvalScriptTarget(cwdOrRepoRoot, scriptPath);
	const storePath = getTrustedScriptsStorePath();
	const store = await readTrustedScriptsStore(storePath);
	const key = toStoreKey(target.repoRoot, target.relativePath);
	const entry = store.entries[key];

	if (!entry) {
		return { ...target, status: "untrusted" };
	}
	if (entry.sha256 !== target.sha256) {
		return { ...target, status: "hash-changed", entry };
	}
	return { ...target, status: "trusted", entry };
}

export async function trustEvalScript(
	cwdOrRepoRoot: string,
	scriptPath: string,
	trustedBy: "interactive" | "explicit" = "explicit",
): Promise<TrustedScriptEntry> {
	const target = await resolveEvalScriptTarget(cwdOrRepoRoot, scriptPath);
	const key = toStoreKey(target.repoRoot, target.relativePath);
	const entry: TrustedScriptEntry = {
		repoRoot: target.repoRoot,
		relativePath: target.relativePath,
		sha256: target.sha256,
		trustedAt: Date.now(),
		trustedBy,
	};
	return withStoreLock(async () => {
		const storePath = getTrustedScriptsStorePath();
		const store = await readTrustedScriptsStore(storePath);
		const next: TrustedScriptsStore = {
			version: 1,
			entries: {
				...store.entries,
				[key]: entry,
			},
		};
		await writeTrustedScriptsStore(storePath, next);
		return entry;
	});
}

export async function revokeEvalScriptTrust(cwdOrRepoRoot: string, scriptPath: string): Promise<boolean> {
	const repoRoot = await resolveRepoRoot(cwdOrRepoRoot);
	const canonicalCwd = await fs.realpath(path.resolve(cwdOrRepoRoot));
	const candidatePath = path.isAbsolute(scriptPath)
		? path.resolve(scriptPath)
		: path.resolve(canonicalCwd, scriptPath);

	let absolutePath: string;
	try {
		absolutePath = await fs.realpath(candidatePath);
	} catch (error) {
		if (!isEnoent(error)) throw error;
		absolutePath = candidatePath;
	}

	const relativePath = toContainedRelativePath(repoRoot, absolutePath);
	if (relativePath === null) {
		throw new EvalScriptSecurityError(`Eval script path "${scriptPath}" resolves outside root "${repoRoot}".`);
	}
	const key = toStoreKey(repoRoot, relativePath);

	return withStoreLock(async () => {
		const storePath = getTrustedScriptsStorePath();
		const store = await readTrustedScriptsStore(storePath);
		if (!Object.hasOwn(store.entries, key)) {
			return false;
		}
		const nextEntries = { ...store.entries };
		delete nextEntries[key];
		await writeTrustedScriptsStore(storePath, { version: 1, entries: nextEntries });
		return true;
	});
}

export async function verifyAndAuthorizeEvalScript(
	scriptPath: string,
	options: VerifyEvalScriptOptions,
): Promise<ResolvedEvalScriptTarget> {
	const check = await checkEvalScriptTrust(options.cwd, scriptPath);
	if (check.status === "trusted") {
		return {
			repoRoot: check.repoRoot,
			relativePath: check.relativePath,
			absolutePath: check.absolutePath,
			sha256: check.sha256,
			bytes: check.bytes,
		};
	}

	const request: EvalScriptTrustRequest = {
		repoRoot: check.repoRoot,
		relativePath: check.relativePath,
		absolutePath: check.absolutePath,
		sha256: check.sha256,
		reason: check.status,
	};

	if (options.trustMode === "require-trusted" || !options.confirmTrust) {
		throw new UntrustedEvalScriptError(request);
	}

	const approved = await options.confirmTrust(request);
	if (!approved) {
		throw new UntrustedEvalScriptError(request);
	}

	const key = toStoreKey(check.repoRoot, check.relativePath);
	await withStoreLock(async () => {
		const storePath = getTrustedScriptsStorePath();
		const store = await readTrustedScriptsStore(storePath);
		await writeTrustedScriptsStore(storePath, {
			version: 1,
			entries: {
				...store.entries,
				[key]: {
					repoRoot: check.repoRoot,
					relativePath: check.relativePath,
					sha256: check.sha256,
					trustedAt: Date.now(),
					trustedBy: "interactive",
				},
			},
		});
	});

	return {
		repoRoot: check.repoRoot,
		relativePath: check.relativePath,
		absolutePath: check.absolutePath,
		sha256: check.sha256,
		bytes: check.bytes,
	};
}
