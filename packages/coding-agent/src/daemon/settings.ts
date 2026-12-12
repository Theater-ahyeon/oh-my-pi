/**
 * Settings declared by the daemon domain (see `config/registry.ts`).
 * `config/all-settings.ts` registers every domain.
 */
import { operatorValue, register } from "../config/registry";
import type { Settings } from "../config/settings";

export const cfgAutomationsAllowTurbo = register({
	id: "automations.allowTurbo",
	protocolDefault: ["rpc", "acp"],
	type: "boolean",
	default: false,
	ui: {
		tab: "interaction",
		group: "Approvals",
		label: "Allow Turbo Automations",
		description:
			'Allow scheduled daemon automations with approvalMode: "turbo" to run with --approval-mode yolo. Off by default (fails closed).',
	},
});

const cfgOperatorAutomationsAllowTurbo = operatorValue(cfgAutomationsAllowTurbo);

/**
 * Whether scheduled daemon automations may run in `turbo` (`--approval-mode yolo`).
 * Uses operator-authority layers only so a repository `.omp/config.yml` cannot enable yolo runs.
 */
export function allowTurboAutomations(settings: Settings): boolean {
	return cfgOperatorAutomationsAllowTurbo.get(settings);
}
