import { afterEach, describe, expect, it, vi } from "bun:test";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	emitSessionShutdownEvent,
	ExtensionRunner,
	loadExtensionFromFactory,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import type { IrcMessage } from "@oh-my-pi/pi-coding-agent/irc/irc-types";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { RemoteObject } from "@oh-my-pi/pi-coding-agent/thread/rpc";
import type { IrcBusProtocol } from "@oh-my-pi/pi-coding-agent/thread/services/agents-protocol";
import { RemoteIrcBus } from "@oh-my-pi/pi-coding-agent/thread/services/agents-remote";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { noopContextActions, noopExtensionActions } from "../helpers/sdk-bare-session";

function makeRegistryBus() {
	const registry = new AgentRegistry();
	const lifecycle = new AgentLifecycleManager(registry);
	const bus = new IrcBus(registry, lifecycle);
	return { registry, lifecycle, bus };
}

function makeFakeSession() {
	const delivered: IrcMessage[] = [];
	const session = {
		isStreaming: true,
		deliverIrcMessage: vi.fn(async (msg: IrcMessage) => {
			delivered.push(msg);
			return "injected" as const;
		}),
		emitIrcRelayObservation: vi.fn(),
	};
	return { session: session as unknown as AgentSession, delivered };
}

async function flushMicrotasks(): Promise<void> {
	await Promise.resolve();
	await Promise.resolve();
	await Bun.sleep(0);
}

describe("IrcBus.subscribe and pi.irc", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		IrcBus.resetGlobalForTests();
	});

	it("counts active subscribers as reachable targets without an AgentRegistry session", async () => {
		const { bus } = makeRegistryBus();
		const received: IrcMessage[] = [];
		const unsub = bus.subscribe("swarm-coord", {}, msg => received.push(msg));

		const receipt = await bus.send({ from: "worker-1", to: "swarm-coord", body: "heartbeat-1" });
		expect(receipt).toEqual({ to: "swarm-coord", outcome: "injected" });
		expect(received.map(m => m.body)).toEqual(["heartbeat-1"]);
		expect(bus.unreadCount("swarm-coord")).toBe(0);

		unsub();
		const afterUnsub = await bus.send({ from: "worker-1", to: "swarm-coord", body: "after" });
		expect(afterUnsub.outcome).toBe("failed");
		expect(received).toHaveLength(1);
	});

	it("suppresses LLM session delivery and mailbox queuing for matched messages while routing unmatched ones normally", async () => {
		const { registry, bus } = makeRegistryBus();
		const fake = makeFakeSession();
		registry.register({ id: "Main", displayName: "Main", kind: "main", status: "idle", session: fake.session });

		const workerEvents: IrcMessage[] = [];
		const unsub = bus.subscribe("Main", { from: "worker-1" }, msg => workerEvents.push(msg));

		const matchedReceipt = await bus.send({ from: "worker-1", to: "Main", body: "progress 50%" });
		expect(matchedReceipt).toEqual({ to: "Main", outcome: "injected" });
		expect(workerEvents.map(m => m.body)).toEqual(["progress 50%"]);
		expect(fake.delivered).toHaveLength(0);
		expect(bus.unreadCount("Main")).toBe(0);
		expect(bus.take("Main")).toBeUndefined();

		const unmatchedReceipt = await bus.send({ from: "reviewer", to: "Main", body: "please review" });
		expect(unmatchedReceipt).toEqual({ to: "Main", outcome: "injected" });
		expect(workerEvents).toHaveLength(1);
		expect(fake.delivered.map(m => m.body)).toEqual(["please review"]);

		unsub();
	});

	it("drains pending mailbox messages via microtask without sync callbacks and preserves FIFO order before live sends", async () => {
		const { bus } = makeRegistryBus();
		bus.park({ from: "w1", to: "coord", body: "p1" });
		bus.park({ from: "w1", to: "coord", body: "p2" });
		expect(bus.unreadCount("coord")).toBe(2);

		const observed: string[] = [];
		const unsub = bus.subscribe("coord", {}, msg => observed.push(msg.body), { drainPending: true });

		// Must NEVER invoke listener synchronously before subscribe returns, and mailbox must already be drained.
		expect(observed).toEqual([]);
		expect(bus.unreadCount("coord")).toBe(0);
		expect(bus.take("coord")).toBeUndefined();

		// Live send arriving before the drain microtask runs must queue behind drained backlog (FIFO).
		const sendPromise = bus.send({ from: "w1", to: "coord", body: "live-3" });
		expect(observed).toEqual([]);

		await sendPromise;
		await flushMicrotasks();
		expect(observed).toEqual(["p1", "p2", "live-3"]);

		unsub();
	});

	it("leaves buffered mailbox messages untouched when drainPending is false", async () => {
		const { bus } = makeRegistryBus();
		bus.park({ from: "w1", to: "coord", body: "buffered" });

		const observed: string[] = [];
		const unsub = bus.subscribe("coord", {}, msg => observed.push(msg.body), { drainPending: false });

		await flushMicrotasks();
		expect(observed).toEqual([]);
		expect(bus.unreadCount("coord")).toBe(1);

		await bus.send({ from: "w1", to: "coord", body: "live" });
		expect(observed).toEqual(["live"]);
		expect(bus.take("coord")?.body).toBe("buffered");

		unsub();
	});

	it("isolates throwing subscribers and supports idempotent unsubscribe", async () => {
		const { bus } = makeRegistryBus();
		const healthy: string[] = [];

		const unsubThrowing = bus.subscribe("coord", {}, () => {
			throw new Error("boom");
		});
		const unsubHealthy = bus.subscribe("coord", {}, msg => healthy.push(msg.body));

		const receipt = await bus.send({ from: "w1", to: "coord", body: "msg-1" });
		expect(receipt.outcome).toBe("injected");
		expect(healthy).toEqual(["msg-1"]);

		// Idempotent multiple unsubscribes
		unsubThrowing();
		unsubThrowing();
		unsubHealthy();
		unsubHealthy();

		const after = await bus.send({ from: "w1", to: "coord", body: "msg-2" });
		expect(after.outcome).toBe("failed");
		expect(healthy).toEqual(["msg-1"]);
	});

	it("RemoteIrcBus.subscribe registers via callSync without sync callback dispatch and unsubscribes via notify", async () => {
		const { bus } = makeRegistryBus();
		const mainStops = new Map<string, () => void>();
		const notified: Array<{ method: string; args: unknown[] }> = [];

		const fakeRemote: RemoteObject<IrcBusProtocol> = {
			id: 1,
			call: vi.fn() as never,
			callSync: ((method: string, ...args: unknown[]) => {
				if (method === "subscribe") {
					const [agentId, filter, deliver, options] = args as [
						string,
						Parameters<IrcBus["subscribe"]>[1],
						(msg: IrcMessage) => void,
						Parameters<IrcBus["subscribe"]>[3],
					];
					const subId = `sub-${mainStops.size + 1}`;
					const stop = bus.subscribe(agentId, filter, deliver, options);
					mainStops.set(subId, stop);
					return subId;
				}
				throw new Error(`Unexpected callSync: ${method}`);
			}) as RemoteObject<IrcBusProtocol>["callSync"],
			notify: ((method: string, ...args: unknown[]) => {
				notified.push({ method, args });
				if (method === "unsubscribe") {
					const [subId] = args as [string];
					mainStops.get(subId)?.();
					mainStops.delete(subId);
				}
			}) as RemoteObject<IrcBusProtocol>["notify"],
		};

		const remoteBus = new RemoteIrcBus(fakeRemote);
		bus.park({ from: "w1", to: "remote-coord", body: "queued" });

		const received: string[] = [];
		const unsub = remoteBus.subscribe("remote-coord", {}, msg => received.push(msg.body), { drainPending: true });
		expect(received).toEqual([]);

		await flushMicrotasks();
		expect(received).toEqual(["queued"]);

		await bus.send({ from: "w1", to: "remote-coord", body: "live" });
		expect(received).toEqual(["queued", "live"]);

		unsub();
		unsub();
		expect(notified).toEqual([{ method: "unsubscribe", args: ["sub-1"] }]);

		const afterUnsub = await bus.send({ from: "w1", to: "remote-coord", body: "ignored" });
		expect(afterUnsub.outcome).toBe("failed");
		expect(received).toEqual(["queued", "live"]);
	});

	it("auto-unsubscribes pi.irc listeners on extension suspend and session shutdown", async () => {
		const { bus } = makeRegistryBus();
		IrcBus.installGlobal(bus);

		const receivedA: string[] = [];
		const receivedB: string[] = [];
		const runtime = new ExtensionRuntime();
		const extA = await loadExtensionFromFactory(
			pi => {
				pi.irc.subscribe("coord-a", {}, msg => receivedA.push(msg.body));
			},
			process.cwd(),
			new EventBus(),
			runtime,
			"<ext-a>",
		);
		const extB = await loadExtensionFromFactory(
			pi => {
				pi.irc.subscribe("coord-b", {}, msg => receivedB.push(msg.body));
			},
			process.cwd(),
			new EventBus(),
			runtime,
			"<ext-b>",
		);

		const authStorage = createInMemoryAuthStorage();
		const runner = new ExtensionRunner(
			[extA, extB],
			runtime,
			process.cwd(),
			SessionManager.inMemory(process.cwd()),
			new ModelRegistry(authStorage, "/nonexistent/models.yml"),
			undefined,
			Settings.isolated(),
		);
		runner.initialize(noopExtensionActions(), noopContextActions());

		expect((await bus.send({ from: "w1", to: "coord-a", body: "a1" })).outcome).toBe("injected");
		expect((await bus.send({ from: "w1", to: "coord-b", body: "b1" })).outcome).toBe("injected");
		expect(receivedA).toEqual(["a1"]);
		expect(receivedB).toEqual(["b1"]);

		// Suspending extA automatically unsubscribes extA's pi.irc listeners while keeping extB alive.
		runner.setSuspendedExtensions(ext => ext === extA);
		expect((await bus.send({ from: "w1", to: "coord-a", body: "a2" })).outcome).toBe("failed");
		expect((await bus.send({ from: "w1", to: "coord-b", body: "b2" })).outcome).toBe("injected");
		expect(receivedB).toEqual(["b1", "b2"]);

		// Session shutdown unsubscribes remaining extensions.
		await emitSessionShutdownEvent(runner);
		expect((await bus.send({ from: "w1", to: "coord-b", body: "b3" })).outcome).toBe("failed");
		expect(receivedB).toEqual(["b1", "b2"]);
	});
});
