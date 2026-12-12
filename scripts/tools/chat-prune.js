import { Manager } from "../core/manager.js";

const MENU_KEY = "chat-prune.menu";
const BATCH_SIZE = 200;
const KEEP_DEFAULT = 100;

/**
 * Ids of every message except the newest `keep`, oldest first.
 * `messages` = iterable of {id, timestamp}. Pure, Node-tested.
 */
export function idsToDelete(messages, keep) {
	const list = [...messages].map((m, index) => ({ id: m.id, ts: Number(m.timestamp) || 0, index }));
	// Oldest first; equal timestamps keep their collection order.
	list.sort((a, b) => a.ts - b.ts || a.index - b.index);
	const n = Math.max(0, Math.floor(Number(keep) || 0));
	return list.slice(0, Math.max(0, list.length - n)).map((m) => m.id);
}

/**
 * Settings-menu entry point. Core opens menus with `new type().render(true)`,
 * so this Application never draws anything: it opens the prune dialog instead.
 */
class ChatPruneMenu extends foundry.applications.api.ApplicationV2 {
	async render() {
		ChatPruneTool.openDialog();
		return this;
	}
}

/**
 * Prune chat history (GM only).
 *
 * A "Prune chat history" button in the module settings opens a confirmation
 * dialog: keep the newest N messages (always starts at 100, never remembered -
 * user rule) and permanently
 * delete every older ChatMessage for everyone, in batches of 200 with a
 * progress notification. No backup (user choice). Chatlog Prune only trims the
 * chat DOM; this removes the documents themselves, so the world loads faster.
 */
export class ChatPruneTool {
	static id = "chat-prune";
	static category = "chat-prune";
	static enabledDefault = true;

	static _busy = false;

	static init() {
		try {
			if (!Manager.isEnabled(this.id)) return;
		} catch {
			return;
		}
		game.settings.registerMenu(Manager.id, MENU_KEY, {
			name: Manager.localize("settings.chat-prune.menu.name"),
			label: Manager.localize("settings.chat-prune.menu.label"),
			hint: Manager.localize("settings.chat-prune.menu.hint"),
			icon: "fa-solid fa-broom",
			type: ChatPruneMenu,
			restricted: true
		});
	}

	static async openDialog() {
		if (!game.user.isGM) return ui.notifications.warn(Manager.localize("chatPrune.gmOnly"));
		if (this._busy) return ui.notifications.warn(Manager.localize("chatPrune.busy"));
		const total = game.messages.size;
		const keep = KEEP_DEFAULT;

		// GOTCHA: DialogV2 turns an element `content` into its innerHTML string, so
		// listeners and the `.value` PROPERTY of elements built here are lost - the
		// first version watched a detached input (live text never changed, Delete
		// read the old 100). Defaults go in as ATTRIBUTES, and the live text +
		// Delete read the RENDERED input via the `render` option / dialog element.
		// The outer <div> must have no attributes (DialogV2 throws).
		const outer = document.createElement("div");
		const inner = document.createElement("div");
		inner.style.cssText = "display: flex; flex-direction: column; gap: 0.6rem; padding: 0.25rem 0;";
		const label = document.createElement("label");
		label.style.cssText = "display: flex; align-items: center; gap: 0.5rem;";
		label.append(Manager.localize("chatPrune.keepLabel"));
		const field = document.createElement("input");
		field.setAttribute("type", "number");
		field.setAttribute("name", "keep");
		field.setAttribute("min", "0");
		field.setAttribute("step", "1");
		field.setAttribute("value", String(keep));
		field.setAttribute("style", "width: 6rem;");
		label.append(field);
		const infoEl = document.createElement("p");
		infoEl.setAttribute("data-chat-prune-info", "");
		infoEl.setAttribute("style", "margin: 0;");
		infoEl.textContent = this._summary(total, keep);
		const warn = document.createElement("p");
		warn.setAttribute("style", "margin: 0; font-weight: bold; color: #a32020;");
		warn.textContent = Manager.localize("chatPrune.warning");
		inner.append(label, infoEl, warn);
		outer.append(inner);

		const parseKeep = (raw) => {
			if (raw === "" || raw === null || raw === undefined) return null;
			const v = Number(raw);
			return Number.isInteger(v) && v >= 0 ? v : null;
		};
		const inputOf = (dialog) => dialog?.element?.querySelector?.('input[name="keep"]') ?? null;
		let lastRaw = String(keep);

		const result = await foundry.applications.api.DialogV2.wait({
			window: { title: Manager.localize("chatPrune.title"), icon: "fa-solid fa-broom" },
			content: outer,
			rejectClose: false,
			render: (_event, dialog) => {
				const input = inputOf(dialog);
				const info = dialog?.element?.querySelector?.("[data-chat-prune-info]");
				if (!input) return;
				const refresh = () => {
					lastRaw = input.value;
					if (info) info.textContent = this._summary(game.messages.size, parseKeep(input.value));
				};
				input.addEventListener("input", refresh);
				// Enter must not submit by accident (the delete can't be undone).
				input.addEventListener("keydown", (event) => {
					if (event.key === "Enter") event.preventDefault();
				});
				refresh();
				input.focus();
				input.select();
			},
			buttons: [
				{
					action: "delete",
					label: Manager.localize("chatPrune.delete"),
					icon: "fa-solid fa-trash",
					callback: (_event, _button, dialog) => parseKeep(inputOf(dialog)?.value ?? lastRaw) ?? false
				},
				{
					action: "cancel",
					label: Manager.localize("chatPrune.cancel"),
					icon: "fa-solid fa-xmark",
					default: true,
					callback: () => false
				}
			]
		}).catch(() => false);

		// `false` (cancel / invalid) and `null` (closed) do nothing; 0 is a valid keep.
		if (typeof result !== "number") {
			if (result === false && parseKeep(lastRaw) === null) ui.notifications.warn(Manager.localize("chatPrune.invalid"));
			return;
		}
		await this.prune(result);
	}

	/** "X of Y messages will be deleted…" line, or the invalid-number hint. */
	static _summary(total, keep) {
		if (keep === null || keep === undefined) return Manager.localize("chatPrune.invalid");
		return Manager.localize("chatPrune.summary", {
			remove: Math.max(0, total - keep).toLocaleString(),
			total: total.toLocaleString(),
			keep: Math.min(keep, total).toLocaleString()
		});
	}

	/** Delete every message except the newest `keep`. GM only. */
	static async prune(keep) {
		if (!game.user.isGM || this._busy) return 0;
		const ids = idsToDelete(game.messages, keep);
		if (!ids.length) {
			ui.notifications.info(Manager.localize("chatPrune.nothing"));
			return 0;
		}
		this._busy = true;
		const total = ids.length;
		let done = 0;
		const note = ui.notifications.info(Manager.localize("chatPrune.progress", { done: 0, total }), { progress: true });
		console.log(`${Manager.id} | chat-prune: deleting ${total} of ${game.messages.size} messages, keeping the newest ${keep}`);
		try {
			for (let i = 0; i < ids.length; i += BATCH_SIZE) {
				// Skip ids that are already gone (deleted by someone else meanwhile).
				const batch = ids.slice(i, i + BATCH_SIZE).filter((id) => game.messages.has(id));
				if (batch.length) await ChatMessage.implementation.deleteDocuments(batch);
				done = Math.min(total, i + BATCH_SIZE);
				note?.update?.({ pct: done / total, message: Manager.localize("chatPrune.progress", { done, total }) });
			}
			ui.notifications.info(Manager.localize("chatPrune.done", { count: total.toLocaleString(), keep: game.messages.size.toLocaleString() }));
			console.log(`${Manager.id} | chat-prune: done, ${game.messages.size} messages left`);
		} catch (error) {
			console.error(`${Manager.id} | chat-prune failed after ${done} of ${total}`, error);
			ui.notifications.error(Manager.localize("chatPrune.failed", { done, total }));
		} finally {
			try {
				note?.update?.({ pct: 1 });
			} catch { /* ignore */ }
			this._busy = false;
		}
		return done;
	}
}
