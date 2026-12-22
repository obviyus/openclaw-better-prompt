import { defineControlUiPlugin, type ControlUiAction } from "openclaw/plugin-sdk/control-ui";
import { METHOD, type Active, type Operations, type Progress, type Receipt } from "./contract.ts";

type Context = Parameters<ControlUiAction["run"]>[0];
type Target = { sessionKey: string; agentId?: string };
type Snapshot = Pick<Progress, "tools" | "toolCount" | "failedCount">;

// A session fork is silent, so its reply never streams: the card shows only the helper's tools.
function summary(progress: Snapshot): string {
	if (!progress.toolCount) return "Reading this chat";
	const tools = `${progress.toolCount} tool${progress.toolCount === 1 ? "" : "s"}`;
	return progress.failedCount ? `${tools} · ${progress.failedCount} failed` : tools;
}

const steps = (progress: Snapshot) =>
	progress.tools.map(({ label, state }) => ({ label, state: state === "ok" ? ("done" as const) : state }));

// The browser that started a run keeps its take token, so a reload or a second tab here can
// still collect the result; another browser or device never can.
const tokens = {
	key: (sessionKey: string) => `better-prompt:${sessionKey}`,
	get(sessionKey: string) {
		try {
			const held = JSON.parse(localStorage.getItem(this.key(sessionKey)) ?? "null") as { runId?: string; token?: string } | null;
			return held && typeof held.runId === "string" && typeof held.token === "string" ? { runId: held.runId, token: held.token } : undefined;
		} catch {
			return undefined;
		}
	},
	set(sessionKey: string, runId: string, token: string) {
		localStorage.setItem(this.key(sessionKey), JSON.stringify({ runId, token }));
	},
	clear(sessionKey: string) {
		localStorage.removeItem(this.key(sessionKey));
	},
};
// One session-scoped method for every caller; the Gateway admits it for chats the caller may write.
type Client = { invoke<K extends keyof Operations>(op: K, input: Operations[K][0], target: Target): Promise<Operations[K][1]> };
const connect = (host: Context["host"]): Client => ({
	invoke: (op, input, target) => host.request(METHOD, { ...target, op, input }),
});

async function waitForRun(client: Client, target: Target, receipt: Receipt, signal: AbortSignal, update?: (p: Progress) => void) {
	while (!signal.aborted) {
		let run: Active;
		try { run = await client.invoke("active", receipt, target); } catch (error) { if (signal.aborted) return; throw error; }
		if (signal.aborted) return;
		if (!run.runId) throw new Error("This /better run is unavailable.");
		if (run.progress) update?.(run.progress);
		if (run.progress?.done) return;
		await new Promise<void>((resolve) => {
			const finish = () => { clearTimeout(timer); signal.removeEventListener("abort", finish); resolve(); };
			const timer = setTimeout(finish, 1000);
			signal.addEventListener("abort", finish, { once: true });
		});
	}
}
export default defineControlUiPlugin({
	id: "better-prompt",
	activate(host) {
		// The helper runs in the Gateway, one per chat, so leaving the chat only retires the card.
		// Coming back attaches to the same run. A "Better and send" with no files does not wait for
		// the return: this browser sends its result while you are on another page. With files, or on
		// a host that cannot say, the result waits in the composer, which alone can send them.
		const away = new Map<string, AbortController>();
		// What a send while away did, shown when its chat opens again.
		const awayOutcomes = new Map<string, { sent: true } | { improved?: string; error: string }>();
		const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

		async function follow(
			{ sessionKey, agentId, composer, host: actionHost, signal }: Context,
			send: boolean,
			prompt: string | undefined,
		) {
			if (!composer || !sessionKey) return;
			if (typeof composer.startTask !== "function") {
				throw new Error("Better needs a newer OpenClaw, with composer tasks. Update OpenClaw, then try again.");
			}
			const client = connect(actionHost);
			const target = { sessionKey, agentId };
			const outcome = prompt === undefined ? awayOutcomes.get(sessionKey) : undefined;
			if (outcome) {
				awayOutcomes.delete(sessionKey);
				if ("sent" in outcome) {
					// The draft this browser improved was sent; the composer starts empty, as after Enter.
					composer.setDraft("");
					return;
				}
				const task = composer.startTask({ title: "Improving your prompt" });
				if (outcome.improved) {
					await task.propose(outcome.improved, { title: `Not sent: ${outcome.error}`, insert: true });
				} else {
					task.fail(outcome.error);
				}
				return;
			}
			const held = tokens.get(sessionKey);
			if (!held && prompt === undefined) return;
			let run: Active = held ? await client.invoke("active", held, target) : {};
			let token = run.runId === held?.runId ? held?.token : undefined;
			if (prompt === undefined) {
				// Attach shows only this button's own run, and only in the browser that started it.
				if (!run.runId || run.send !== send || !token) return;
			} else if (!run.runId || run.progress?.done || !token) {
				// A click starts fresh unless this browser's run is still working; then it shows that.
				const started = await client.invoke("start", { prompt, send }, target);
				tokens.set(sessionKey, started.runId, started.token);
				token = started.token;
				run = { runId: started.runId, startedAt: started.startedAt, send };
			}
			const runId = run.runId;
			if (!runId || !token) return;
			// Coming back takes over a send that was waiting while away; only a text-only one waits there.
			const waiting = away.get(sessionKey);
			waiting?.abort();
			// The composer cannot be read once the chat closes, so remember its last answer. Accepted:
			// a file added in the last second before leaving is missed and stays in the composer.
			// Hosts before openclaw/openclaw#230346 answer undefined, which counts as having files.
			let textOnly = composer.hasAttachments === false;
			// The host shows the card, the clock, Cancel and the pressed icon from here on.
			const task = composer.startTask({ title: "Improving your prompt", startedAt: run.startedAt });
			if (run.progress) task.update({ summary: summary(run.progress), steps: steps(run.progress) });
			const receipt = { runId, token };
			// Cancel stops the helper; leaving the chat aborts `signal` too and keeps it running.
			task.signal.addEventListener(
				"abort",
				() => {
					if (!signal.aborted) void client.invoke("cancel", receipt, target).catch(() => {});
				},
				{ once: true },
			);
			try {
				await waitForRun(client, target, receipt, task.signal, (progress) => {
					textOnly = composer.hasAttachments === false;
					task.update({ summary: summary(progress), steps: steps(progress) });
				});
				if (task.signal.aborted) {
					if (signal.aborted && run.send && textOnly && (prompt !== undefined || waiting)) sendWhenDone(target, runId, token);
					return;
				}
				// Accepted: leaving while this call is in flight loses the rewrite, since the Gateway has
				// already handed it over. The original draft and its files stay in the composer.
				const result = await client.invoke("take", { runId, token }, target);
				tokens.clear(sessionKey);
				if (result.improved) {
					// Replaces the draft at once as one undoable edit; with send, the composer then sends it.
					const done = result.readOnly
						? "Better rewrote your prompt read-only: this chat did not let it run commands"
						: "Better rewrote your prompt";
					// This chat's model runs only in its agent runtime (ACP), so the helper used the agent's default.
					const title = result.fallbackModel ? `${done}. It used ${result.fallbackModel}, since this chat's model runs only in its agent runtime` : done;
					// After a reload the composer may have lost its files, so only a send that this page
					// already knew was text-only, and still is, goes out without a look.
					const resumedSend = run.send && prompt === undefined && !(waiting && textOnly);
					await task.propose(result.improved, {
						title: resumedSend ? `${title}. Review attachments before sending` : title,
						insert: true,
						send: run.send && !resumedSend,
					});
				} else if (!result.cancelled) {
					task.fail(result.error ?? "The helper failed without an error message.");
				}
			} catch (error) {
				if (!task.signal.aborted) task.fail(message(error));
			}
		}

		// Left the chat during a text-only "Better and send": send the result as the composer would, with the
		// session's own model and effort, keyed by the run so the Gateway admits it once. This uses
		// the plugin's own host: the chat action's host stops events and calls once the chat closes.
		// Accepted: coming back in the moment between the take and the send can show a failed card
		// while the send still lands.
		function sendWhenDone(target: Target, runId: string, token: string) {
			const { sessionKey } = target;
			const client = connect(host);
			const stop = new AbortController();
			away.set(sessionKey, stop);
			void waitForRun(client, target, { runId, token }, stop.signal)
				.then(async () => {
					if (stop.signal.aborted) return;
					const result = await client.invoke("take", { runId, token }, target);
					tokens.clear(sessionKey);
					if (!result.improved) {
						if (!result.cancelled) awayOutcomes.set(sessionKey, { error: result.error ?? "The helper failed without an error message." });
						return;
					}
					try {
						await host.request("chat.send", { ...target, message: result.improved, idempotencyKey: `${runId}:send` });
						awayOutcomes.set(sessionKey, { sent: true });
					} catch (error) {
						awayOutcomes.set(sessionKey, { improved: result.improved, error: message(error) });
					}
				})
				.catch((error: unknown) => awayOutcomes.set(sessionKey, { error: message(error) }))
				.finally(() => {
					if (away.get(sessionKey) === stop) away.delete(sessionKey);
				});
		}

		// "Better and send" runs the same helper, then sends the result as Enter would.
		const register = (id: string, label: string, icon: string, send: boolean) =>
			host.ui.registerAction({
				id,
				label,
				icon,
				placement: "composer",
				// Better deepens what you typed, so it waits for a draft, like the send button.
				// A host without the draft in resolve stays enabled, so the click explains what is missing.
				resolve: ({ draft }) =>
					draft === undefined || draft.trim() ? {} : { disabled: true, label: `${label}: type a prompt first` },
				run: (context) => follow(context, send, context.composer?.draft ?? ""),
				attach: (context) => follow(context, send, undefined),
			});
		register("better", "Better", "pencilSparkles", false);
		register("better-send", "Better and send", "zap", true);
	},
});
