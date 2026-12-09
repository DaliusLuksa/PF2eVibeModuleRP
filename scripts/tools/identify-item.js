import { Manager } from "../core/manager.js";

const MODULE_ROOT = "modules/pf2e-vibemodulerp";
const WINDOW_ID = "vibe-identify-item";
const WINDOW_TEMPLATE = `${MODULE_ROOT}/templates/identify-item.hbs`;
const CHAT_TEMPLATE = `${MODULE_ROOT}/templates/identify-item-chat.hbs`;
const ATTEMPT_SECONDS = 600;
/** Item flag holding failed attempts: `{ <actorId>: {name, time} }` (time = world time in seconds). */
const FAILURES_FLAG = "identifyFailures";

/* Ports of pf2e's private DC helpers (pf2e.mjs ~16824-16958, 8.7.1). */
const DC_ADJUSTMENTS = new Map([
	["incredibly-easy", -10],
	["very-easy", -5],
	["easy", -2],
	["normal", 0],
	["hard", 2],
	["very-hard", 5],
	["incredibly-hard", 10]
]);
const DC_BY_LEVEL = new Map([
	[-1, 13], [0, 14], [1, 15], [2, 16], [3, 18], [4, 19], [5, 20], [6, 22], [7, 23], [8, 24],
	[9, 26], [10, 27], [11, 28], [12, 30], [13, 31], [14, 32], [15, 34], [16, 35], [17, 36],
	[18, 38], [19, 39], [20, 40], [21, 42], [22, 44], [23, 46], [24, 48], [25, 50]
]);
const TRADITION_SKILLS = { arcane: "arcana", primal: "nature", divine: "religion", occult: "occultism" };

/**
 * [Vibed] Identify Item (GM only).
 *
 * Load an unidentified item (drag it onto the slot or pick it from the party's
 * unidentified items), tick the party members who try, and Start: they roll one
 * after another (best chance first) with the system's own blind identify action
 * (Identify Magic / Identify Alchemy / Recall Knowledge) against the same DCs
 * the system's Identify Item window shows, until one succeeds or all fail.
 * Optionally every attempt advances world time by 10 minutes (Calendaria picks
 * up game.time). A public summary (names + result only) is posted, and on a
 * success the item is identified and its card is posted for everyone.
 */
export class IdentifyItemTool {
	static id = "identify-item";
	static category = "identify-item";
	static enabledDefault = true;

	static settings = [
		{
			key: "skipTime",
			scope: "user",
			config: false,
			type: Boolean,
			default: true
		}
	];

	static init() {
		this._ensureStylesheet();
		try {
			const mod = game.modules.get(Manager.id);
			if (!mod.api) mod.api = {};
			mod.api.identifyItem = (item) => this.execute(item);
		} catch {}
	}

	static ready() {
		// However the item gets identified (this macro, the system's Identify button, ...),
		// its failed-attempt record is no longer needed.
		Hooks.on("updateItem", (item, change) => {
			if (!game.user.isActiveGM || !Manager.isEnabled(this.id)) return;
			if (foundry.utils.getProperty(change, "system.identification.status") !== "identified") return;
			if (item.getFlag(Manager.id, FAILURES_FLAG) === undefined) return;
			item.unsetFlag(Manager.id, FAILURES_FLAG).catch((error) =>
				console.warn(`${Manager.id} | identify-item could not clear failed attempts on ${item.uuid}`, error)
			);
		});
	}

	/* -------------------------------------------- */
	/*  Failed attempts (1 day lockout)             */
	/* -------------------------------------------- */

	/** Seconds in one day of the active calendar (Calendaria drives game.time). */
	static _daySeconds() {
		const days = game.time?.calendar?.days;
		const seconds = (days?.hoursPerDay ?? 24) * (days?.minutesPerHour ?? 60) * (days?.secondsPerMinute ?? 60);
		return seconds > 0 ? seconds : 86400;
	}

	/** World time → "D MMMM, Y HH:mm" via Calendaria, else the core calendar. */
	static formatTime(time) {
		try {
			const api = globalThis.CALENDARIA?.api;
			if (api?.timestampToDate && api?.formatDate) {
				const date = api.timestampToDate(time);
				if (date) return `${api.formatDate(date, "dateLong")} ${api.formatDate(date, "time24")}`.trim();
			}
		} catch (error) {
			console.warn(`${Manager.id} | identify-item Calendaria date formatting failed`, error);
		}
		try {
			return game.time.calendar.format(time);
		} catch {
			return `${Math.round(time)}s`;
		}
	}

	static failures(item) {
		const data = item?.getFlag?.(Manager.id, FAILURES_FLAG);
		return data && typeof data === "object" ? data : {};
	}

	/** The actor's failed attempt that still blocks a retry, with its unlock time, or null. */
	static lockout(item, actor, now = game.time.worldTime) {
		const entry = this.failures(item)[actor.id];
		if (!entry || !Number.isFinite(entry.time)) return null;
		const until = entry.time + this._daySeconds();
		return now < until ? { time: entry.time, until } : null;
	}

	/** Adds the new failures and drops expired entries. */
	static async _saveFailures(item, newFailures) {
		const now = game.time.worldTime;
		const day = this._daySeconds();
		const merged = {};
		for (const [id, entry] of Object.entries({ ...this.failures(item), ...newFailures })) {
			if (Number.isFinite(entry?.time) && now < entry.time + day) merged[id] = entry;
		}
		// Replace the whole record (a plain setFlag would merge and keep expired keys).
		if (item.getFlag(Manager.id, FAILURES_FLAG) !== undefined) await item.unsetFlag(Manager.id, FAILURES_FLAG);
		if (Object.keys(merged).length) await item.setFlag(Manager.id, FAILURES_FLAG, merged);
	}

	static async clearFailures(item) {
		if (item?.getFlag(Manager.id, FAILURES_FLAG) === undefined) return;
		await item.unsetFlag(Manager.id, FAILURES_FLAG);
	}

	static _t(key, data) {
		return Manager.localize(`identifyItem.${key}`, data);
	}

	/** Runtime fallback: a new manifest stylesheet needs a full Foundry restart. */
	static _ensureStylesheet() {
		try {
			const present = [...document.querySelectorAll('link[rel="stylesheet"]')].some((l) =>
				l.getAttribute("href")?.includes("identify-item.css")
			);
			if (present) return;
			const link = document.createElement("link");
			link.rel = "stylesheet";
			link.type = "text/css";
			link.href = `${MODULE_ROOT}/styles/identify-item.css`;
			document.head.appendChild(link);
			console.log(`${Manager.id} | identify-item stylesheet injected at runtime (manifest link missing — restart Foundry to load it normally)`);
		} catch (error) {
			console.warn(`${Manager.id} | identify-item stylesheet injection failed`, error);
		}
	}

	static execute(item = null) {
		if (!Manager.isEnabled(this.id)) {
			ui.notifications.warn(this._t("notify.disabled"));
			return null;
		}
		if (!game.user.isGM) {
			ui.notifications.warn(this._t("notify.gmOnly"));
			return null;
		}
		foundry.applications.instances.get(WINDOW_ID)?.close();
		const win = new IdentifyItemWindow();
		if (item && this.validate(item, { warn: true })) win.itemUuid = item.uuid;
		return win.render({ force: true });
	}

	/* -------------------------------------------- */
	/*  Items                                       */
	/* -------------------------------------------- */

	/** An unidentified physical item owned by an actor (needed for the item card) and not in a compendium. */
	static validate(item, { warn = false } = {}) {
		const fail = (key) => {
			if (warn) ui.notifications.warn(this._t(`notify.${key}`, { name: item?.name ?? "" }));
			return false;
		};
		if (!item?.isOfType?.("physical")) return fail("notPhysical");
		if (item.pack) return fail("inCompendium");
		if (!item.actor) return fail("noActor");
		if (item.isIdentified) return fail("alreadyIdentified");
		return true;
	}

	/** Party characters (pf2e Party actor), else every player-owned character. */
	static partyMembers() {
		const party = game.actors.party;
		let list = party?.members?.filter((a) => a.isOfType("character")) ?? [];
		if (!list.length) list = game.actors.filter((a) => a.isOfType("character") && a.hasPlayerOwner);
		return list;
	}

	/** Unidentified items carried by the party (members + party stash). */
	static candidateItems() {
		const actors = [...this.partyMembers()];
		const party = game.actors.party;
		if (party && !actors.includes(party)) actors.push(party);
		const items = [];
		for (const actor of actors) {
			for (const item of actor.inventory?.contents ?? []) {
				if (this.validate(item)) items.push(item);
			}
		}
		return items;
	}

	/* -------------------------------------------- */
	/*  DCs (verbatim port of getIdentificationData) */
	/* -------------------------------------------- */

	static defaultAdjustment(item) {
		const rarity = item.traits?.has?.("cursed") ? "unique" : item.rarity;
		switch (rarity) {
			case "uncommon": return "hard";
			case "rare": return "very-hard";
			case "unique": return "incredibly-hard";
			default: return "normal";
		}
	}

	static adjustmentOptions(selected) {
		return Object.entries(CONFIG.PF2E.dcAdjustments).map(([value, label]) => {
			const mod = DC_ADJUSTMENTS.get(value) ?? 0;
			return {
				value,
				label: `${game.i18n.localize(label).titleCase()} (${mod >= 0 ? "+" : ""}${mod})`,
				selected: value === selected
			};
		});
	}

	/** @returns {{dcs: Record<string, number>, action: string}} */
	static identificationData(item, adjustment) {
		const pwol = !!game.pf2e.settings?.variants?.pwol?.enabled;
		const level = item.level ?? 0;
		const raw = DC_BY_LEVEL.get(level) ?? 14;
		const base = pwol ? raw - Math.max(level, 0) : raw;
		const adjusted = base + (DC_ADJUSTMENTS.get(adjustment) ?? 0);
		let dcs;
		if (item.isMagical) {
			const traits = new Set(item.system.traits.value.filter((t) => t in TRADITION_SKILLS));
			const offTradition = traits.size
				? Object.entries(TRADITION_SKILLS).filter(([t]) => !traits.has(t)).map(([, s]) => s)
				: [];
			const offMod = Number(game.settings.get("pf2e", "identifyMagicNotMatchingTraditionModifier")) || 0;
			dcs = { arcana: adjusted, nature: adjusted, occultism: adjusted, religion: adjusted };
			for (const s of offTradition) dcs[s] = adjusted + offMod;
		} else {
			dcs = { crafting: adjusted };
		}
		const action = item.isMagical ? "identify-magic" : item.isAlchemical ? "identify-alchemy" : "recall-knowledge";
		return { dcs, action };
	}

	/** Best skill for an actor: highest modifier vs its DC (untrained allowed). */
	static bestSkill(actor, dcs) {
		let best = null;
		for (const [slug, dc] of Object.entries(dcs)) {
			const statistic = actor.getStatistic(slug);
			if (!statistic) continue;
			const mod = statistic.mod ?? statistic.check?.mod ?? 0;
			if (!best || mod - dc > best.mod - best.dc) best = { slug, dc, mod, label: statistic.label, rank: statistic.rank ?? 0 };
		}
		return best;
	}

	/* -------------------------------------------- */
	/*  Run                                         */
	/* -------------------------------------------- */

	static _waitForDice(message) {
		const wait = game.dice3d?.waitFor3DAnimationByMessageID;
		if (!message?.id || typeof wait !== "function") return Promise.resolve();
		return Promise.race([
			wait.call(game.dice3d, message.id).catch(() => null),
			new Promise((resolve) => setTimeout(resolve, 15_000))
		]);
	}

	/** One blind identify check via the system action; resolves to `{success, outcome, total, die}` or null. */
	static async _attempt(actor, action, skill) {
		const settings = game.user.flags?.pf2e?.settings;
		const prevCheck = settings?.showCheckDialogs;
		try {
			if (settings) settings.showCheckDialogs = false;
			const results = await action.use({
				actors: [actor],
				statistic: skill.slug,
				difficultyClass: { value: skill.dc, visibility: "gm" }
			});
			const result = Array.isArray(results) ? results[0] : null;
			await this._waitForDice(result?.message);
			const outcome = result?.outcome ?? null;
			if (!outcome) return null;
			const roll = result?.roll ?? null;
			return {
				success: outcome === "success" || outcome === "criticalSuccess",
				outcome,
				total: roll?.total ?? null,
				die: roll?.dice?.[0]?.total ?? null
			};
		} finally {
			if (settings && prevCheck !== undefined) settings.showCheckDialogs = prevCheck;
		}
	}

	/**
	 * @param {Item} item
	 * @param {Actor[]} actors participants (any order; sorted best chance first)
	 * @param {{adjustment: string, skipTime: boolean}} options
	 * @returns {Promise<boolean>} true when the run finished
	 */
	static async run(item, actors, { adjustment, skipTime }) {
		await game.settings.set(Manager.id, `${this.id}.skipTime`, !!skipTime);
		if (!this.validate(item, { warn: true })) return false;
		// A character who failed within the last day may not try again yet.
		actors = actors.filter((actor) => !this.lockout(item, actor));
		if (!actors.length) {
			ui.notifications.warn(this._t("notify.noParticipants"));
			return false;
		}
		const { dcs, action: actionSlug } = this.identificationData(item, adjustment);
		const action = game.pf2e.actions.get(actionSlug);
		if (!action) {
			ui.notifications.error(this._t("notify.noAction", { action: actionSlug }));
			return false;
		}

		const queue = actors
			.map((actor) => ({ actor, skill: this.bestSkill(actor, dcs) }))
			.filter((entry) => entry.skill)
			.sort((a, b) => b.skill.mod - b.skill.dc - (a.skill.mod - a.skill.dc));
		if (!queue.length) {
			ui.notifications.warn(this._t("notify.noParticipants"));
			return false;
		}

		// Capture the mystified look before identifying changes name/img.
		const { name, img } = item.getMystifiedData("unidentified");
		const unidentified = { name, img };

		const attempts = [];
		const newFailures = {};
		let winner = null;
		for (const { actor, skill } of queue) {
			let result = null;
			try {
				result = await this._attempt(actor, action, skill);
			} catch (error) {
				console.error(`${Manager.id} | identify-item roll failed for ${actor.name}`, error);
			}
			if (!result) {
				attempts.push({ name: actor.name, img: actor.img, error: true });
				continue;
			}
			const success = result.success;
			// Failed attempts lock that character out for a day (rolls that errored don't count).
			if (!success) newFailures[actor.id] = { name: actor.name, time: game.time.worldTime };
			attempts.push({
				name: actor.name,
				img: actor.img,
				success,
				// GM-only details (rendered inside data-visibility="gm").
				gm: {
					degree: game.i18n.localize(`PF2E.Check.Result.Degree.Check.${result.outcome}`),
					critical: result.outcome === "criticalSuccess" || result.outcome === "criticalFailure",
					outcome: result.outcome,
					skill: `${skill.label} [${game.i18n.localize(`PF2E.ProficiencyLevel${skill.rank}`)}]`,
					total: result.total,
					die: result.die,
					dc: skill.dc
				}
			});
			if (skipTime) {
				try {
					await game.time.advance(ATTEMPT_SECONDS);
				} catch (error) {
					console.warn(`${Manager.id} | identify-item time advance failed`, error);
				}
			}
			if (success) {
				winner = actor;
				break;
			}
		}

		const minutes = skipTime ? attempts.filter((a) => !a.error).length * (ATTEMPT_SECONDS / 60) : 0;
		const content = await foundry.applications.handlebars.renderTemplate(CHAT_TEMPLATE, {
			item: unidentified,
			attempts,
			winner: winner?.name ?? null,
			minutes
		});
		await ChatMessage.create(
			{ content, speaker: ChatMessage.getSpeaker({ alias: this._t("chat.speaker") }) },
			{ messageMode: "public" }
		);

		if (winner) {
			try {
				await item.setIdentificationStatus("identified");
				await item.toMessage(undefined, { mode: "public" });
			} catch (error) {
				console.error(`${Manager.id} | identify-item could not identify/post ${item.uuid}`, error);
				ui.notifications.error(this._t("notify.identifyFailed"));
			}
			// Identified: the failed-attempt record goes away (the updateItem hook does it too).
			try {
				await this.clearFailures(item);
			} catch (error) {
				console.warn(`${Manager.id} | identify-item could not clear failed attempts`, error);
			}
		} else if (Object.keys(newFailures).length) {
			try {
				await this._saveFailures(item, newFailures);
			} catch (error) {
				console.error(`${Manager.id} | identify-item could not save failed attempts`, error);
				ui.notifications.error(this._t("notify.saveFailed"));
			}
		}
		return true;
	}
}

/* -------------------------------------------- */
/*  Window                                      */
/* -------------------------------------------- */

const { HandlebarsApplicationMixin, ApplicationV2 } = foundry.applications.api;

class IdentifyItemWindow extends HandlebarsApplicationMixin(ApplicationV2) {
	constructor(options = {}) {
		super(options);
		this.itemUuid = null;
		this.adjustment = null;
		/** Unchecked participant actor ids. */
		this.excluded = new Set();
		this.skipTime = !!Manager.setting(IdentifyItemTool.id, "skipTime");
		this.busy = false;
		this._hookIds = [];
	}

	static DEFAULT_OPTIONS = {
		id: WINDOW_ID,
		classes: ["vibe-identify-item"],
		window: {
			icon: "fa-regular fa-circle-question",
			title: "pf2e-vibemodulerp.identifyItem.title",
			resizable: true
		},
		position: { width: 420, height: "auto" },
		actions: {
			clearItem: IdentifyItemWindow.#onClearItem,
			clearAttempts: IdentifyItemWindow.#onClearAttempts,
			start: IdentifyItemWindow.#onStart,
			postItem: IdentifyItemWindow.#onPostItem,
			cancel: IdentifyItemWindow.#onCancel
		}
	};

	static PARTS = {
		body: { template: WINDOW_TEMPLATE, root: true }
	};

	get item() {
		if (!this.itemUuid) return null;
		const item = fromUuidSync(this.itemUuid);
		return item && IdentifyItemTool.validate(item) ? item : null;
	}

	setItem(item) {
		this.itemUuid = item?.uuid ?? null;
		this.adjustment = item ? IdentifyItemTool.defaultAdjustment(item) : null;
		this.render();
	}

	async _prepareContext(options) {
		const context = await super._prepareContext(options);
		const item = this.item;
		if (!item) this.itemUuid = null;
		const party = IdentifyItemTool.partyMembers();
		const now = game.time.worldTime;
		// Items nobody can try right now stay selectable so the GM can see when each character may retry.
		const candidates = IdentifyItemTool.candidateItems().map((i) => {
			const blocked = party.length > 0 && party.every((a) => IdentifyItemTool.lockout(i, a, now));
			const base = `${i.getMystifiedData("unidentified").name} — ${i.getMystifiedData("identified").name} (${i.actor.name})`;
			return {
				uuid: i.uuid,
				label: blocked ? `${base} ${IdentifyItemTool._t("window.noOneCanTry")}` : base
			};
		});
		if (!item) {
			return Object.assign(context, { hasItem: false, candidates, busy: this.busy });
		}
		this.adjustment ??= IdentifyItemTool.defaultAdjustment(item);
		const { dcs, action } = IdentifyItemTool.identificationData(item, this.adjustment);
		const rows = Object.entries(dcs).map(([slug, dc]) => ({
			label: game.i18n.localize(CONFIG.PF2E.skills[slug]?.label ?? slug),
			dc
		}));
		const participants = party
			.map((actor) => {
				const skill = IdentifyItemTool.bestSkill(actor, dcs);
				const lock = IdentifyItemTool.lockout(item, actor, now);
				return {
					id: actor.id,
					name: actor.name,
					img: actor.img,
					locked: !!lock,
					lockTooltip: lock
						? IdentifyItemTool._t("window.locked", {
							failed: IdentifyItemTool.formatTime(lock.time),
							until: IdentifyItemTool.formatTime(lock.until)
						})
						: "",
					checked: !lock && !this.excluded.has(actor.id),
					skill: skill
						? `${skill.label} [${game.i18n.localize(`PF2E.ProficiencyLevel${skill.rank}`)}] ${skill.mod >= 0 ? "+" : ""}${skill.mod} vs DC ${skill.dc}`
						: "—",
					untrained: !!skill && !skill.rank,
					margin: skill ? skill.mod - skill.dc : -Infinity
				};
			})
			.sort((a, b) => a.locked - b.locked || b.margin - a.margin);
		const anyChecked = participants.some((p) => p.checked);
		const allLocked = participants.length > 0 && participants.every((p) => p.locked);
		const titleKey = item.isMagical ? "PF2E.identification.IdentifyMagicDCs" : item.isAlchemical ? "PF2E.identification.IdentifyAlchemyDCs" : "PF2E.identification.IdentifyGenericDCs";
		return Object.assign(context, {
			hasItem: true,
			candidates,
			item: {
				img: item.getMystifiedData("unidentified").img,
				name: item.getMystifiedData("unidentified").name,
				realName: item.getMystifiedData("identified").name,
				owner: item.actor?.name ?? ""
			},
			dcTitle: game.i18n.localize(titleKey),
			action,
			rows,
			adjustments: IdentifyItemTool.adjustmentOptions(this.adjustment),
			participants,
			anyChecked,
			startBlocked: allLocked
				? IdentifyItemTool._t("window.everyoneLocked")
				: !anyChecked ? IdentifyItemTool._t("notify.noParticipants") : "",
			hasFailures: Object.keys(IdentifyItemTool.failures(item)).length > 0,
			skipTime: this.skipTime,
			busy: this.busy
		});
	}

	_onFirstRender(context, options) {
		super._onFirstRender?.(context, options);
		const rerender = () => {
			if (!this.busy && this.rendered && !this._editing()) this.render();
		};
		this._hookIds = [
			["createItem", Hooks.on("createItem", rerender)],
			["updateItem", Hooks.on("updateItem", rerender)],
			["deleteItem", Hooks.on("deleteItem", rerender)],
			// Lockouts expire as world time passes.
			["updateWorldTime", Hooks.on("updateWorldTime", rerender)]
		];
		// Drop target lives on the window content so a drop anywhere loads the item.
		this.element.addEventListener("dragover", (event) => event.preventDefault());
		this.element.addEventListener("drop", (event) => this._onDrop(event));
	}

	_editing() {
		const active = this.element?.ownerDocument?.activeElement;
		return !!active && this.element.contains(active) && active.matches("select, input");
	}

	_onClose(options) {
		super._onClose?.(options);
		for (const [hook, id] of this._hookIds) Hooks.off(hook, id);
		this._hookIds = [];
	}

	async _onDrop(event) {
		event.preventDefault();
		if (this.busy) return;
		let data;
		try {
			data = foundry.applications.ux.TextEditor.implementation.getDragEventData(event);
		} catch {
			return;
		}
		if (data?.type !== "Item" || !data.uuid) {
			ui.notifications.warn(IdentifyItemTool._t("notify.notPhysical", { name: "" }));
			return;
		}
		const item = await fromUuid(data.uuid);
		if (!IdentifyItemTool.validate(item, { warn: true })) return;
		this.setItem(item);
	}

	_onRender(context, options) {
		super._onRender?.(context, options);
		const root = this.element;
		root.querySelector("select[name='candidate']")?.addEventListener("change", (event) => {
			const uuid = event.currentTarget.value;
			const item = uuid ? fromUuidSync(uuid) : null;
			if (item && IdentifyItemTool.validate(item, { warn: true })) this.setItem(item);
		});
		root.querySelector("select[name='adjustment']")?.addEventListener("change", (event) => {
			this.adjustment = event.currentTarget.value;
			this.render();
		});
		root.querySelectorAll("input[data-participant]").forEach((input) => {
			input.addEventListener("change", () => {
				if (input.checked) this.excluded.delete(input.dataset.participant);
				else this.excluded.add(input.dataset.participant);
				this.render();
			});
		});
		root.querySelector("input[name='skipTime']")?.addEventListener("change", (event) => {
			this.skipTime = event.currentTarget.checked;
		});
	}

	static #onClearItem() {
		if (this.busy) return;
		this.setItem(null);
	}

	/** GM override: forget every failed attempt on this item (re-renders via the updateItem hook). */
	static async #onClearAttempts() {
		if (this.busy) return;
		const item = this.item;
		if (!item) return;
		try {
			await IdentifyItemTool.clearFailures(item);
			ui.notifications.info(IdentifyItemTool._t("notify.attemptsCleared", { name: item.getMystifiedData("unidentified").name }));
		} catch (error) {
			console.error(`${Manager.id} | identify-item could not clear failed attempts`, error);
			ui.notifications.error(IdentifyItemTool._t("notify.saveFailed"));
		}
	}

	static #onPostItem(event) {
		return this.item?.toMessage(event);
	}

	static async #onStart() {
		if (this.busy) return;
		const item = this.item;
		if (!item) return;
		const actors = IdentifyItemTool.partyMembers().filter((a) => !this.excluded.has(a.id) && !IdentifyItemTool.lockout(item, a));
		this.busy = true;
		this.render();
		let done = false;
		try {
			done = await IdentifyItemTool.run(item, actors, { adjustment: this.adjustment, skipTime: this.skipTime });
		} catch (error) {
			console.error(`${Manager.id} | identify-item run failed`, error);
			ui.notifications.error(IdentifyItemTool._t("notify.runFailed"));
		} finally {
			this.busy = false;
		}
		if (done) this.close();
		else if (this.rendered) this.render();
	}

	static #onCancel() {
		return this.close();
	}
}
