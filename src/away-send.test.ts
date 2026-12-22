import assert from "node:assert/strict";
import { test } from "node:test";
import type { ControlUiAction } from "openclaw/plugin-sdk/control-ui";
import plugin from "./control-ui.ts";

// Leaving the chat during "Better and send": only a composer that says it holds no files is sent for.
const cases = [
	{ name: "no files: sent once, with the draft cleared on return", files: false, background: true },
	{ name: "files: waits for the user", files: true, background: false },
	{ name: "older host that cannot say: waits for the user", files: undefined, background: false },
];
for (const { name, files, background } of cases) test(`left the chat, ${name}`, async () => {
	const actions = new Map<string, ControlUiAction>();
	const stored = new Map<string, string>();
	const prior = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
	Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => stored.set(k, v), removeItem: (k: string) => stored.delete(k) } });
	try {
		let page = new AbortController();
		let done = false;
		const sent: unknown[] = [];
		const drafts: string[] = [];
		const proposals: unknown[] = [];
		const receipt = { runId: "better-prompt:one", token: "token-0123456789abcdef" };
		const host = {
			ui: { registerAction: (a: ControlUiAction) => actions.set(a.id, a) },
			request: async (method: string, p: { op: string }) => {
				if (method === "chat.send") { sent.push(p); return {}; }
				if (p.op === "start") return { ...receipt, startedAt: 1 };
				if (p.op === "active") return { runId: receipt.runId, send: true, progress: { done, tools: [], toolCount: 0, failedCount: 0 } };
				assert.equal(p.op, "take");
				return { improved: "revised draft" };
			},
		};
		await plugin.activate(host as never);
		const action = actions.get("better-send")!;
		const context = () => {
			const { signal } = page;
			return { host, sessionKey: "agent:main:own", agentId: "main", signal, composer: {
				draft: "my draft",
				get hasAttachments() { signal.throwIfAborted(); return files; },
				setDraft: (text: string) => drafts.push(text),
				startTask: () => ({ signal, update() {}, fail(message: string) { assert.fail(message); }, propose: (...args: unknown[]) => proposals.push(args) }),
			} } as never;
		};
		const running = action.run(context());
		await new Promise((resolve) => setTimeout(resolve, 20));
		done = true;
		page.abort();
		await running;
		await new Promise((resolve) => setTimeout(resolve, 20));
		const message = { sessionKey: "agent:main:own", agentId: "main", message: "revised draft", idempotencyKey: `${receipt.runId}:send` };
		assert.deepEqual(sent, background ? [message] : []);
		page = new AbortController();
		await action.attach?.(context());
		assert.equal(sent.length, background ? 1 : 0);
		assert.deepEqual(drafts, background ? [""] : []);
		assert.deepEqual(proposals, background ? [] : [["revised draft", { title: "Better rewrote your prompt. Review attachments before sending", insert: true, send: false }]]);
		assert.equal(stored.size, 0);
	} finally { if (prior) Object.defineProperty(globalThis, "localStorage", prior); else Reflect.deleteProperty(globalThis, "localStorage"); }
});
