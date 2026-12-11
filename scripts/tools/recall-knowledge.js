import { Manager } from "../core/manager.js";
import { BestiaryFixesTool } from "./bestiary-fixes.js";

const MODULE_ROOT = "modules/pf2e-vibemodulerp";
const BT_ID = "pf2e-bestiary-tracking";
const EV_ID = "pf2e-thaum-vuln";
const BT_TYPES = new Set([`${BT_ID}.creature`, `${BT_ID}.npc`]);
const WINDOW_ID = "vibe-recall-knowledge";
const WINDOW_TEMPLATE = `${MODULE_ROOT}/templates/recall-knowledge.hbs`;
const REVIEW_TEMPLATE = `${MODULE_ROOT}/templates/recall-knowledge-review.hbs`;
const SOCKET_EVENT = `module.${Manager.id}`;
const SOCKET_REQUEST = "recallKnowledgeRequest";
const SOCKET_REVEAL_NAME = "recallKnowledgeRevealName";
const FLAG = "recallKnowledge";
const CUSTOM = "custom";

/** Reveal categories, in display order. `name` is auto-revealed, never asked. */
const CATEGORIES = [
	"name", "level", "rarity", "trait",
	"ac", "hp", "perception", "fortitude", "reflex", "will",
	"skill", "attribute", "speed", "sense", "language",
	"immunity", "weakness", "resistance",
	"attack", "action", "passive", "spell", "description"
];
const ASKABLE = CATEGORIES.filter((c) => c !== "name");

/*
 * Creature identification data — ported from the Workbench macro
 * "Recall_Knowledge" (xdy-pf2e-workbench asymonous-benefactor-macros, internal
 * "XDY DO_NOT_IMPORT Recall_Knowledge") that the GM uses. Its trait map plus the
 * three traits pf2e's own map has and the macro lacks (dream, shade, time).
 */
const IDENTIFY_SKILLS = {
	aberration: ["occultism"],
	astral: ["occultism"],
	animal: ["nature"],
	beast: ["arcana", "nature"],
	celestial: ["religion"],
	construct: ["arcana", "crafting"],
	dragon: ["arcana"],
	dream: ["occultism"],
	elemental: ["arcana", "nature"],
	ethereal: ["occultism"],
	fey: ["nature"],
	fiend: ["religion"],
	fungus: ["nature"],
	giant: ["society"],
	humanoid: ["society"],
	monitor: ["religion"],
	ooze: ["occultism"],
	plant: ["nature"],
	shade: ["religion"],
	spirit: ["occultism"],
	time: ["occultism"],
	undead: ["religion"]
};
const RANK_COLORS = ["#443730", "#171f69", "#3c005e", "#5e4000", "#5e0000"];
const RANK_NAMES = ["UNTRAINED", "TRAINED", "EXPERT", "MASTER", "LEGENDARY"];
const DOS_LABELS = ["CrFail", "Fail", "Suc", "CrSuc"];
const DOS_COLORS = ["red", "orange", "royalblue", "green"];
const DOS = ["criticalFailure", "failure", "success", "criticalSuccess"];
/** DC steps: very easy, easy, normal, hard, very hard, incredibly hard. */
const LADDER = [-5, -2, 0, 2, 5, 10];
const FIRST_DC_INDEX = { common: 2, uncommon: 3, rare: 4, unique: 5 };
const PRIMARY_COLS = 4;
const UNSPECIFIC_COLS = 5;
const SPECIFIC_COLS = 6;
const ORDINALS = ["1st", "2nd", "3rd", "4th", "5th", "6th"];

const signed = (n) => (typeof n === "number" ? `${n >= 0 ? "+" : ""}${n}` : String(n ?? "?"));
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

/** Workbench macro's level DC (14 + level + level/3, ×2 above 20). */
export function levelDC(level) {
	if (level > 20) return level * 2;
	return 14 + level + (level < 0 ? 0 : Math.floor(level / 3));
}

/** Ladder slot used by attempt `attempt` (1-based) of a table starting at `start`; null past incredibly hard. */
export function ladderIndex(start, attempt) {
	const idx = start + attempt - 1;
	return idx >= 0 && idx < LADDER.length ? idx : null;
}

/** Raw degree of success (0…3) incl. natural 20 / 1, exactly like the macro. */
export function baseDegree(total, die, dc) {
	const diff = total - dc;
	let dos = diff >= 10 ? 3 : diff >= 0 ? 2 : diff <= -10 ? 0 : 1;
	if (die === 20 && dos < 3) dos++;
	else if (die === 1 && dos > 0) dos--;
	return dos;
}

/**
 * [Vibed] Recall Knowledge (PF2E Bestiary Tracking reveal requests).
 *
 * The player targets a creature with a Bestiary Tracking entry and picks ONE
 * thing to ask about (a category or "Custom"). The creature's name is revealed
 * automatically. The active GM's client rolls one d20 and builds the same card
 * the GM's Workbench Recall_Knowledge macro posts (every identification skill
 * and Lore against the attempt DC ladder), plus a per-character attempt count
 * and the results for the current attempt. The GM always decides in a review
 * popup; approved entries are revealed the way Bestiary Tracking's own chat
 * reveal does it. Bestiary Tracking itself is never modified.
 */
export class RecallKnowledgeTool {
	static id = "recall-knowledge";
	static category = "recall-knowledge";
	static enabledDefault = true;

	/** Attempt counts `{ "<characterId>|<pageId>": n }`, written only by the active GM. */
	static settings = [
		{ key: "attempts", scope: "world", config: false, type: Object, default: {} }
	];

	static _countQueue = Promise.resolve();

	static init() {
		this._ensureStylesheet();
		try {
			const mod = game.modules.get(Manager.id);
			if (!mod.api) mod.api = {};
			mod.api.recallKnowledge = () => this.execute();
		} catch {}
	}

	static ready() {
		game.socket.on(SOCKET_EVENT, this._onSocketMessage.bind(this));
		Hooks.on("renderChatMessageHTML", this._onRenderChatMessage.bind(this));
		Hooks.on("preUpdateJournalEntryPage", this._onPreUpdatePage.bind(this));
		if (game.user.isActiveGM) this._healIWRReveals().catch((error) =>
			console.error(`${Manager.id} | recall-knowledge IWR reveal heal failed`, error));
	}

	/* -------------------------------------------- */
	/*  Whole IWR reveals (table rule)              */
	/* -------------------------------------------- */

	static IWR_KINDS = ["immunities", "weaknesses", "resistances"];

	/**
	 * Paths that complete a revealed IWR entry: its value (weaknesses/resistances) and every
	 * exception / double-vs. Bestiary Tracking reveals these separately ("detailed IWR");
	 * the table always reveals the whole entry, so they follow the entry's own reveal.
	 */
	static _iwrDetailPaths(kind, key, entry) {
		if (!entry || typeof entry !== "object" || entry.empty) return [];
		const base = `system.${kind}.${key}`;
		const paths = [];
		if (kind !== "immunities" && "valueRevealed" in entry) paths.push(`${base}.valueRevealed`);
		for (const sub of ["exceptions", "doubleVs"]) {
			for (const [subKey, value] of Object.entries(entry[sub] ?? {})) {
				if (value && typeof value === "object" && !subKey.includes(".")) paths.push(`${base}.${sub}.${subKey}.revealed`);
			}
		}
		return paths;
	}

	/** Any client: an IWR entry being revealed also reveals its value + exceptions (every route, incl. Bestiary Tracking's own toggle). */
	static _onPreUpdatePage(page, changes) {
		if (!this._isBestiaryPage(page) || !changes) return;
		const flat = Object.keys(changes).some((k) => k.startsWith("system."));
		const read = (path) => (flat && path in changes ? changes[path] : foundry.utils.getProperty(changes, path));
		const write = (path) => {
			if (flat) changes[path] = true;
			else foundry.utils.setProperty(changes, path, true);
		};
		for (const kind of this.IWR_KINDS) {
			for (const [key, entry] of Object.entries(page._source?.system?.[kind] ?? {})) {
				if (read(`system.${kind}.${key}.revealed`) !== true) continue;
				for (const path of this._iwrDetailPaths(kind, key, entry)) {
					if (read(path) === undefined) write(path);
				}
			}
		}
	}

	/** Active GM at load: complete IWR entries revealed earlier without their value / exceptions. */
	static async _healIWRReveals() {
		const bestiary = this._bestiary();
		if (!bestiary) return;
		let healed = 0;
		for (const page of bestiary.pages) {
			if (!this._isBestiaryPage(page)) continue;
			const update = {};
			for (const kind of this.IWR_KINDS) {
				for (const [key, entry] of Object.entries(page._source?.system?.[kind] ?? {})) {
					if (entry?.revealed !== true) continue;
					for (const path of this._iwrDetailPaths(kind, key, entry)) {
						if (foundry.utils.getProperty(page._source, path) !== true) update[path] = true;
					}
				}
			}
			if (!Object.keys(update).length) continue;
			await page.update(update);
			healed++;
		}
		if (healed) {
			console.log(`${Manager.id} | recall-knowledge: completed IWR reveals (value + exceptions) on ${healed} Bestiary page(s)`);
			this._refreshBestiary();
		}
	}

	static _t(key, data) {
		return Manager.localize(`recallKnowledge.${key}`, data);
	}

	/** Runtime fallback: a new manifest stylesheet needs a full Foundry restart. */
	static _ensureStylesheet() {
		try {
			const present = [...document.querySelectorAll('link[rel="stylesheet"]')].some((l) =>
				l.getAttribute("href")?.includes("recall-knowledge.css")
			);
			if (present) return;
			const link = document.createElement("link");
			link.rel = "stylesheet";
			link.type = "text/css";
			link.href = `${MODULE_ROOT}/styles/recall-knowledge.css`;
			document.head.appendChild(link);
			console.log(`${Manager.id} | recall-knowledge stylesheet injected at runtime (manifest link missing — restart Foundry to load it normally)`);
		} catch (error) {
			console.warn(`${Manager.id} | recall-knowledge stylesheet injection failed`, error);
		}
	}

	static _activeGM() {
		return game.users.activeGM ?? game.users.find((u) => u.isGM && u.active) ?? null;
	}

	static _send(gm, payload) {
		game.socket.emit(SOCKET_EVENT, payload, { recipients: [gm.id] });
	}

	/* -------------------------------------------- */
	/*  Entry point (player)                        */
	/* -------------------------------------------- */

	static async execute() {
		if (!Manager.isEnabled(this.id)) {
			ui.notifications.warn(this._t("notify.disabled"));
			return null;
		}
		if (!game.modules.get(BT_ID)?.active) {
			ui.notifications.warn(this._t("notify.noBestiaryModule"));
			return null;
		}
		const character = this._character();
		if (!character) {
			ui.notifications.warn(this._t("notify.noCharacter"));
			return null;
		}
		const targets = [...game.user.targets];
		if (targets.length !== 1) {
			ui.notifications.warn(this._t("notify.oneTarget"));
			return null;
		}
		const token = targets[0];
		if (!token.actor?.isOfType?.("npc")) {
			ui.notifications.warn(this._t("notify.notCreature"));
			return null;
		}
		const page = this.findPage(token) ?? (await this._autoAdd(token));
		if (!page) {
			if (page !== false) ui.notifications.warn(this._t("notify.notInBestiary"));
			return null;
		}
		const gm = this._activeGM();
		if (!gm) {
			ui.notifications.warn(this._t("notify.noGm"));
			return null;
		}
		this.ensureNameRevealed(page).catch((error) => console.error(`${Manager.id} | recall-knowledge name reveal failed`, error));
		foundry.applications.instances.get(WINDOW_ID)?.close();
		const characterToken = character.getActiveTokens?.(false, true)?.find((t) => t.parent === canvas.scene) ?? null;
		return new RecallKnowledgeWindow({
			characterUuid: character.uuid,
			characterTokenUuid: characterToken?.uuid ?? null,
			tokenUuid: token.document.uuid,
			pageUuid: page.uuid
		}).render({ force: true });
	}

	/**
	 * Diverse Lore (thaumaturge): the same player window, but the request reuses
	 * the Exploit Vulnerability roll (`evMessageId`) instead of a new check.
	 * Called from the Exploit Vulnerability window (ExploitVulnBestiaryTool).
	 */
	static async openDiverseLore({ character, targetToken, evMessageId }) {
		if (!Manager.isEnabled(this.id)) {
			ui.notifications.warn(this._t("notify.disabled"));
			return null;
		}
		const tokenDoc = targetToken?.document ?? targetToken;
		const page = this.findPage(targetToken) ?? (await this._autoAdd(targetToken));
		if (!character || !tokenDoc?.uuid || !page) {
			if (page !== false) ui.notifications.warn(this._t("notify.notInBestiary"));
			return null;
		}
		if (!this._activeGM()) {
			ui.notifications.warn(this._t("notify.noGm"));
			return null;
		}
		this.ensureNameRevealed(page).catch((error) => console.error(`${Manager.id} | recall-knowledge name reveal failed`, error));
		foundry.applications.instances.get(WINDOW_ID)?.close();
		const characterToken = character.getActiveTokens?.(false, true)?.find((t) => t.parent === canvas.scene) ?? null;
		return new RecallKnowledgeWindow({
			characterUuid: character.uuid,
			characterTokenUuid: characterToken?.uuid ?? null,
			tokenUuid: tokenDoc.uuid,
			pageUuid: page.uuid,
			evMessageId,
			window: { title: this._t("diverseLore.title.window"), icon: "fa-solid fa-book-skull" }
		}).render({ force: true });
	}

	/** Controlled token's character (owned), else the user's assigned character. */
	static _character() {
		const controlled = canvas?.tokens?.controlled ?? [];
		const fromToken = controlled.map((t) => t.actor).find((a) => a?.isOfType?.("character") && a.isOwner);
		if (fromToken) return fromToken;
		const assigned = game.user.character;
		return assigned?.isOfType?.("character") ? assigned : null;
	}

	/* -------------------------------------------- */
	/*  Bestiary Tracking data                      */
	/* -------------------------------------------- */

	static _bestiary() {
		try {
			return game.journal.get(game.settings.get(BT_ID, "bestiary-tracking")) ?? null;
		} catch {
			return null;
		}
	}

	/** The token's Bestiary Tracking page (same match Bestiary Tracking uses), or null. */
	static findPage(token) {
		const bestiary = this._bestiary();
		const baseActor = token?.document?.baseActor ?? token?.baseActor ?? token?.actor;
		if (!bestiary || !baseActor) return null;
		const page = bestiary.pages.find((p) => {
			if (!BT_TYPES.has(p.type)) return false;
			try {
				return typeof p.system.actorBelongs === "function"
					? p.system.actorBelongs(baseActor)
					: p.system.uuid === baseActor.uuid;
			} catch {
				return p.system.uuid === baseActor.uuid;
			}
		});
		if (!page || page.system.hidden) return null;
		return page;
	}

	/**
	 * No visible entry: Bestiary fixes adds the creature silently or unhides its entry
	 * (the target is visible); then the visible page. False when that failed and a
	 * warning with the reason was already shown, null otherwise.
	 */
	static async _autoAdd(token) {
		try {
			const result = await BestiaryFixesTool.resolveEntry(token, { unhide: true });
			if (result.page && !result.reason) return this.findPage(token);
			return BestiaryFixesTool.reportFailure(result, token) ? false : null;
		} catch (error) {
			console.error(`${Manager.id} | recall-knowledge auto-add failed`, error);
			return null;
		}
	}

	static _isBestiaryPage(page) {
		return !!page && BT_TYPES.has(page.type);
	}

	/** Creature name as the PLAYER may see it. */
	static displayName(page) {
		const name = page?.system?.name;
		if (name?.revealed) return name.custom || name.value;
		return this._t("unknownCreature");
	}

	/** Same refresh Bestiary Tracking's own reveal code sends. */
	static _refreshBestiary() {
		game.socket.emit(`module.${BT_ID}`, { action: "UpdateBestiary", data: {} });
		Hooks.callAll("UpdateBestiary", {});
	}

	/** Reveal the creature's name if it is still hidden (owner direct, else via the GM). */
	static async ensureNameRevealed(page) {
		if (!this._isBestiaryPage(page) || page.system?.name?.revealed !== false) return;
		if (page.isOwner) {
			await page.update({ "system.name.revealed": true });
			this._refreshBestiary();
			return;
		}
		const gm = this._activeGM();
		if (gm) this._send(gm, { action: SOCKET_REVEAL_NAME, pageUuid: page.uuid });
	}

	/** Bestiary Tracking stores some labels as i18n keys (e.g. "PF2E.Skill.Acrobatics"). */
	static _loc(text) {
		const s = String(text ?? "");
		return /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)+$/.test(s) ? game.i18n.localize(s) : s;
	}

	static _label(config, key) {
		if (key == null) return "?";
		const raw = config?.[key];
		if (raw) return game.i18n.localize(raw);
		return String(key).replace(/-/g, " ").titleCase();
	}

	/**
	 * Every revealable entry of a page: `{id, category, label, paths, fake, revealed, empty}`.
	 * `paths` are the `system.*.revealed` keys flipped to true on reveal.
	 */
	static entries(page) {
		const sys = page?.system;
		if (!sys) return [];
		const out = [];
		const none = this._t("none");
		const add = (category, key, label, paths, { fake = false, revealed = false, empty = false } = {}) => {
			out.push({ id: `${category}:${key}`, category, label: String(label ?? "?"), paths, fake: !!fake, revealed: !!revealed, empty: !!empty });
		};
		const single = (category, field, path, labelFn) => {
			if (!field || typeof field !== "object" || !("revealed" in field)) return;
			add(category, category, labelFn(field), [`system.${path}.revealed`], { revealed: field.revealed });
		};
		const each = (category, record, path, labelFn, extraPaths = () => []) => {
			for (const [key, value] of Object.entries(record ?? {})) {
				if (!value || typeof value !== "object" || !("revealed" in value)) continue;
				add(category, key, value.empty ? none : labelFn(value),
					[`system.${path}.${key}.revealed`, ...extraPaths(key, value)],
					{ fake: value.fake, revealed: value.revealed, empty: value.empty });
			}
		};
		const sections = [
			() => single("name", sys.name, "name", (f) => f.custom || f.value),
			() => single("level", sys.level, "level", (f) => f.custom || f.value),
			() => single("rarity", sys.rarity, "rarity", (f) => this._label(CONFIG.PF2E.rarityTraits, f.value)),
			() => each("trait", sys.traits, "traits", (v) => this._label(CONFIG.PF2E.creatureTraits, v.value)),
			() => single("ac", sys.ac, "ac", (f) => f.custom || f.value),
			() => single("hp", sys.hp, "hp", (f) => f.custom || f.value),
			() => single("perception", sys.senses?.perception, "senses.perception", (f) => f.custom || signed(f.value)),
			() => single("fortitude", sys.saves?.fortitude, "saves.fortitude", (f) => f.custom || signed(f.value)),
			() => single("reflex", sys.saves?.reflex, "saves.reflex", (f) => f.custom || signed(f.value)),
			() => single("will", sys.saves?.will, "saves.will", (f) => f.custom || signed(f.value)),
			() => each("skill", sys.skills, "skills", (v) => `${this._loc(v.label || v.value)} ${signed(v.totalModifier)}`),
			() => each("attribute", sys.abilities, "abilities", (v) => `${this._label(CONFIG.PF2E.abilities, v.key)} ${signed(v.mod)}`),
			() => each("speed", sys.speeds?.values, "speeds.values", (v) => `${this._label(CONFIG.PF2E.speedTypes, v.type)} ${v.value} ft`),
			() => each("sense", sys.senses?.senses, "senses.senses", (v) => `${this._label(CONFIG.PF2E.senses, v.type)}${v.range ? ` ${v.range} ft` : ""}`),
			() => each("language", sys.languages?.values, "languages.values", (v) => this._label(CONFIG.PF2E.languages, v.value)),
			() => each("immunity", sys.immunities, "immunities", (v) => this._loc(v.customLabel) || this._label(CONFIG.PF2E.immunityTypes, v.type)),
			() => each("weakness", sys.weaknesses, "weaknesses",
				(v) => `${this._loc(v.customLabel) || this._label(CONFIG.PF2E.weaknessTypes, v.type)} ${v.value ?? ""}`.trim(),
				(key, v) => (v.empty ? [] : [`system.weaknesses.${key}.valueRevealed`])),
			() => each("resistance", sys.resistances, "resistances",
				(v) => `${this._loc(v.customLabel) || this._label(CONFIG.PF2E.resistanceTypes, v.type)} ${v.value ?? ""}`.trim(),
				(key, v) => (v.empty ? [] : [`system.resistances.${key}.valueRevealed`])),
			() => each("attack", sys.attacks, "attacks", (v) => `${this._loc(v.label)} ${signed(v.totalModifier)}`),
			() => each("action", sys.actions, "actions", (v) => this._loc(v.label)),
			() => each("passive", sys.passives, "passives", (v) => this._loc(v.label)),
			() => {
				for (const [entryKey, entry] of Object.entries(sys.spells?.entries ?? {})) {
					for (const [levelKey, level] of Object.entries(entry?.levels ?? {})) {
						for (const [spellKey, spell] of Object.entries(level?.spells ?? {})) {
							if (!spell || typeof spell !== "object" || !("revealed" in spell)) continue;
							const rank = levelKey === "Cantrips" ? this._t("cantrip") : this._t("rank", { rank: level.value ?? levelKey });
							add("spell", `${entryKey}.${levelKey}.${spellKey}`, `${this._loc(spell.label)} (${rank})`, [
								`system.spells.entries.${entryKey}.revealed`,
								`system.spells.entries.${entryKey}.levels.${levelKey}.spells.${spellKey}.revealed`
							], { revealed: spell.revealed });
						}
					}
				}
			},
			() => {
				const pub = sys.notes?.public;
				if (!pub || !("revealed" in pub)) return;
				const text = (pub.value ?? "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
				if (!text) return;
				add("description", "description", text.length > 60 ? `${text.slice(0, 60)}…` : text, ["system.notes.public.revealed"], { revealed: pub.revealed });
			}
		];
		for (const section of sections) {
			try {
				section();
			} catch (error) {
				console.warn(`${Manager.id} | recall-knowledge could not read a Bestiary Tracking section`, error);
			}
		}
		return out;
	}

	static hiddenEntries(page) {
		return this.entries(page).filter((e) => !e.revealed);
	}

	/** Category names for a list of revealed entries: "AC, Weaknesses (2)". */
	static summarize(entries) {
		const counts = new Map();
		for (const e of entries) counts.set(e.category, (counts.get(e.category) ?? 0) + 1);
		return CATEGORIES.filter((c) => counts.has(c))
			.map((c) => (counts.get(c) > 1 ? `${this._t(`group.${c}`)} (${counts.get(c)})` : this._t(`group.${c}`)))
			.join(", ");
	}

	static pickLabel(pick) {
		return pick === CUSTOM ? this._t("custom") : this._t(`category.${pick}`);
	}

	/* -------------------------------------------- */
	/*  Request (player → GM)                       */
	/* -------------------------------------------- */

	/** @returns {Promise<boolean>} true when the request went out */
	static async ask({ characterUuid, characterTokenUuid, tokenUuid, pageUuid, pick, evMessageId = null }) {
		const gm = this._activeGM();
		if (!gm) {
			ui.notifications.warn(this._t("notify.noGm"));
			return false;
		}
		if (!pick) {
			ui.notifications.warn(this._t("notify.noPick"));
			return false;
		}
		const request = { id: foundry.utils.randomID(), userId: game.user.id, characterUuid, characterTokenUuid, tokenUuid, pageUuid, pick };
		if (evMessageId) request.evMessageId = evMessageId;
		if (gm.id === game.user.id) await this._receive(request);
		else this._send(gm, { action: SOCKET_REQUEST, request });
		if (evMessageId) await this.markDiverseLoreSent(evMessageId);
		ui.notifications.info(this._t(evMessageId ? "diverseLore.sent" : "notify.sent"));
		return true;
	}

	static DIVERSE_LORE_SENT = "diverseLoreSent";

	/** Marks the Exploit Vulnerability roll as used for Diverse Lore (locks its button). Owner or GM writes. */
	static async markDiverseLoreSent(evMessageId) {
		const message = game.messages.get(evMessageId);
		if (!message?.isOwner || message.getFlag(Manager.id, this.DIVERSE_LORE_SENT)) return;
		try {
			await message.setFlag(Manager.id, this.DIVERSE_LORE_SENT, true);
		} catch (error) {
			console.warn(`${Manager.id} | could not mark Diverse Lore as used`, error);
		}
	}

	static isDiverseLoreSent(message) {
		return !!message?.getFlag(Manager.id, this.DIVERSE_LORE_SENT);
	}

	static _onSocketMessage(data, userId) {
		if (!game.user.isGM || this._activeGM()?.id !== game.user.id) return;
		if (data?.action === SOCKET_REVEAL_NAME) {
			fromUuid(data.pageUuid)
				.then((page) => (this._isBestiaryPage(page) ? this.ensureNameRevealed(page) : null))
				.catch((error) => console.error(`${Manager.id} | recall-knowledge name reveal failed`, error));
			return;
		}
		if (data?.action !== SOCKET_REQUEST) return;
		const request = data.request;
		if (!request || request.userId !== userId) return;
		this._receive(request).catch((error) => console.error(`${Manager.id} | recall-knowledge request failed`, error));
	}

	/* -------------------------------------------- */
	/*  Attempt counter (GM)                        */
	/* -------------------------------------------- */

	static _countKey(character, page) {
		return `${character.id}|${page.id}`;
	}

	static _counts() {
		try {
			return foundry.utils.deepClone(Manager.setting(this.id, "attempts") ?? {});
		} catch {
			return {};
		}
	}

	/** Serialized write so two quick requests can't overwrite each other. */
	static _writeCount(key, fn) {
		const run = this._countQueue.then(async () => {
			const counts = this._counts();
			counts[key] = fn(counts[key] ?? 0);
			await game.settings.set(Manager.id, `${this.id}.attempts`, counts);
			return counts[key];
		});
		this._countQueue = run.catch(() => null);
		return run;
	}

	/* -------------------------------------------- */
	/*  Calculations (port of the GM's macro)       */
	/* -------------------------------------------- */

	static _breakdownMode() {
		try {
			return game.settings.get("xdy-pf2e-workbench", "rkBreakdown");
		} catch {
			return "all";
		}
	}

	static* _predicateRollOptions(predicate) {
		for (const t of predicate ?? []) {
			if (t && typeof t === "object") {
				for (const v of Object.values(t)) yield* this._predicateRollOptions(Array.isArray(v) ? v : [v]);
			} else {
				yield t;
			}
		}
	}

	/** Silent skill roll (no message) to read the modifier, roll options and breakdown, like the macro. */
	static async _skillResult(actor, slug, target, breakdownMode) {
		const skill = actor.skills?.[slug];
		if (!skill) return null;
		const rank = skill.rank ?? 0;
		const extraRollOptions = ["action:recall-knowledge", `action:recall-knowledge:${slug}`, `skill:rank:${rank}`];
		if (target) extraRollOptions.push(...target.getSelfRollOptions("target"));
		const [fakeRoll, fakeMsg] = await new Promise((resolve, reject) => {
			Promise.resolve(skill.roll({
				callback: (roll, _outcome, msg) => resolve([roll, msg]),
				createMessage: false,
				rollMode: CONST.DICE_ROLL_MODES.BLIND,
				skipDialog: true,
				extraRollOptions
			})).then((r) => (r ? null : resolve([null, null]))).catch(reject);
		});
		if (!fakeRoll) return null;
		const rollOptions = fakeMsg?.getFlag?.("pf2e", "context.options") ?? [];
		let breakdown = null;
		if (breakdownMode !== "none" && fakeMsg?.flavor) {
			const div = document.createElement("div");
			div.innerHTML = fakeMsg.flavor;
			const node = div.querySelector("div.modifiers");
			if (node && breakdownMode === "extra") {
				const boring = new Set([...Object.keys(CONFIG.PF2E.abilities), "proficiency"]);
				node.querySelectorAll("[data-slug]").forEach((e) => {
					if (boring.has(e.dataset.slug)) e.remove();
				});
			}
			if (node?.childElementCount > 0) breakdown = node.outerHTML;
		}
		const applied = [];
		const unapplied = [];
		for (const mod of skill.modifiers ?? []) {
			const opts = [...this._predicateRollOptions(mod.predicate)];
			if (!opts.includes("action:recall-knowledge")) continue;
			const entry = { slug: mod.slug, label: mod.label, signedValue: mod.signedValue ?? signed(mod.modifier), source: mod.source ?? null };
			(mod.predicate?.test?.(rollOptions) ? applied : unapplied).push(entry);
		}
		return {
			slug,
			label: skill.label,
			rank,
			modifier: fakeRoll.options?.totalModifier ?? skill.mod ?? 0,
			breakdown,
			applied,
			unapplied,
			rollOptions,
			domains: fakeMsg?.getFlag?.("pf2e", "context.domains") ?? []
		};
	}

	/** Port of the macro's `adjustDoS` (degree-of-success adjustments on the roll's domains). */
	static _adjustDoS(actor, roll, domains, rollOptions) {
		const options = [...rollOptions, `check:total:${roll.total}`, `check:total:natural:${roll.die}`, `check:total:delta:${roll.delta}`];
		const adjustments = domains.flatMap((domain) =>
			actor.synthetics?.degreeOfSuccessAdjustments?.[domain]?.flatMap((a) =>
				a.predicate?.test?.(options) ? [a.adjustments?.all ?? [], a.adjustments?.[DOS[roll.dos]] ?? []].flat() : []
			) ?? []
		);
		if (!adjustments.length) return { dos: roll.dos };
		const results = adjustments.map((a) => {
			const specific = DOS.indexOf(a.amount);
			return { dos: specific !== -1 ? specific : Math.clamp(roll.dos + a.amount, 0, 3), label: a.label };
		});
		return results.reduce((acc, r) => (r.dos < acc.dos ? acc : r));
	}

	/** Every outcome on the full DC ladder, so the card can be recalculated for any attempt. */
	static _outcomes(actor, result, d20, ladder) {
		const total = d20 + result.modifier;
		return ladder.map((dc) => {
			const base = baseDegree(total, d20, dc);
			let adj = { dos: base };
			try {
				adj = this._adjustDoS(actor, { die: d20, total, delta: total - dc, dos: base }, result.domains, result.rollOptions);
			} catch (error) {
				console.warn(`${Manager.id} | recall-knowledge degree adjustment failed`, error);
			}
			return { base, adj: adj.dos, label: adj.label ?? null };
		});
	}

	static async compute(actor, creature) {
		const roll = await new Roll("1d20").evaluate({ allowInteractive: false });
		const d20 = roll.total;
		const level = creature.level ?? 0;
		const rarity = creature.rarity ?? "common";
		const base = levelDC(level);
		const ladder = LADDER.map((m) => base + m);
		const start = FIRST_DC_INDEX[rarity] ?? FIRST_DC_INDEX.common;
		const breakdownMode = this._breakdownMode();
		const hasFeat = (slug) => actor.itemTypes?.feat?.some((i) => i.slug === slug);

		const traits = creature.traits instanceof Set ? creature.traits : new Set(creature.system?.traits?.value ?? []);
		const primary = new Set();
		for (const [trait, skills] of Object.entries(IDENTIFY_SKILLS)) if (traits.has(trait)) skills.forEach((s) => primary.add(s));
		const unifiedTheory = hasFeat("unified-theory") && !primary.has("arcana") && ["religion", "occultism", "nature"].some((s) => primary.has(s));
		if (unifiedTheory) primary.add("arcana");

		const settings = game.user.flags?.pf2e?.settings;
		const prev = settings?.showCheckDialogs;
		const skills = [];
		const lores = [];
		try {
			if (settings) settings.showCheckDialogs = false;
			for (const slug of primary) {
				const r = await this._skillResult(actor, slug, creature, breakdownMode);
				if (!r) continue;
				if (slug === "arcana" && unifiedTheory) r.label = actor.itemTypes.feat.find((i) => i.slug === "unified-theory")?.name ?? r.label;
				skills.push(r);
			}
			for (const skill of Object.values(actor.skills ?? {})) {
				if (!skill?.lore) continue;
				const r = await this._skillResult(actor, skill.slug, creature, breakdownMode);
				if (r) lores.push(r);
			}
		} finally {
			if (settings && prev !== undefined) settings.showCheckDialogs = prev;
		}

		const all = [...skills, ...lores];
		const appliedSlugs = new Set(all.flatMap((r) => r.applied.map((m) => m.slug)));
		const potential = [...new Map(all.flatMap((r) => r.unapplied.filter((m) => !appliedSlugs.has(m.slug)).map((m) => [m.slug, m]))).values()];
		const notes = [];
		if (hasFeat("dubious-knowledge")) notes.push({ uuid: "Compendium.pf2e.feats-srd.Item.1Bt7uCW2WI4sM84P", label: "Dubious Knowledge" });
		if (hasFeat("unmistakable-lore")) notes.push({ uuid: "Compendium.pf2e.feats-srd.Item.XvX1EyxWbbBF32NV", label: "Unmistakable Lore" });

		const pack = (r) => ({
			slug: r.slug,
			label: r.label,
			rank: r.rank,
			modifier: r.modifier,
			total: d20 + r.modifier,
			breakdown: r.breakdown,
			outcomes: this._outcomes(actor, r, d20, ladder)
		});
		return {
			roll,
			calc: {
				d20,
				level,
				rarity,
				levelDC: base,
				ladder,
				start,
				skills: skills.map(pack),
				lores: lores.map(pack),
				potential,
				notes
			}
		};
	}

	/* -------------------------------------------- */
	/*  GM side                                     */
	/* -------------------------------------------- */

	static async _receive(request) {
		if (request.evMessageId) return this._receiveDiverseLore(request);
		const character = await fromUuid(request.characterUuid);
		const targetDoc = await fromUuid(request.tokenUuid);
		const creature = targetDoc?.actor ?? null;
		const page = await fromUuid(request.pageUuid);
		if (!character || !creature || !this._isBestiaryPage(page)) {
			console.warn(`${Manager.id} | recall-knowledge request could not be resolved`, request);
			return;
		}
		await this.ensureNameRevealed(page);
		const key = this._countKey(character, page);
		const attempt = await this._writeCount(key, (n) => n + 1);
		const { roll, calc } = await this.compute(character, creature);
		const state = {
			status: "pending",
			attempt,
			calc,
			revealed: [],
			request: {
				...request,
				key,
				characterName: character.name,
				characterImg: character.img,
				creatureName: creature.name,
				creatureImg: targetDoc.texture?.src ?? creature.img
			}
		};
		const speakerToken = request.characterTokenUuid ? await fromUuid(request.characterTokenUuid) : null;
		const message = await ChatMessage.create({
			style: CONST.CHAT_MESSAGE_STYLES.OTHER,
			content: this.cardHtml(state),
			speaker: ChatMessage.getSpeaker({ actor: character, token: speakerToken ?? undefined }),
			whisper: ChatMessage.getWhisperRecipients("GM").map((u) => u.id),
			blind: true,
			rolls: [roll],
			flags: {
				[Manager.id]: { [FLAG]: state },
				pf2e: {
					context: {
						type: "skill-check",
						title: this._t("title.action"),
						options: ["action:recall-knowledge", "check:type:skill", "secret"],
						traits: ["concentrate", "secret"],
						rollMode: CONST.DICE_ROLL_MODES.BLIND,
						origin: { actor: character.uuid, token: speakerToken?.uuid ?? null },
						target: { actor: creature.uuid, token: targetDoc.uuid }
					}
				}
			}
		});
		if (message) this.openReview(message);
	}

	/* -------------------------------------------- */
	/*  Diverse Lore (GM)                           */
	/* -------------------------------------------- */

	/** PF2e Exploit Vulnerability's own "Esoteric Lore DC Modifier" world setting (default 0). */
	static _esotericDCModifier() {
		try {
			return Number(game.settings.get(EV_ID, "esotericLoreModifier")) || 0;
		} catch {
			return 0;
		}
	}

	/**
	 * Pure Diverse Lore math: the Exploit Vulnerability total against the
	 * creature's Recall Knowledge DC ladder. A natural 20 / 1 is just a value
	 * here (user rule), so only the total decides the degree.
	 */
	static diverseLoreCalc({ total, d20, level, rarity, dcModifier = 0, label }) {
		const base = levelDC(level ?? 0) + dcModifier;
		const ladder = LADDER.map((m) => base + m);
		const start = FIRST_DC_INDEX[rarity] ?? FIRST_DC_INDEX.common;
		const outcomes = ladder.map((dc) => {
			const dos = baseDegree(total, 0, dc);
			return { base: dos, adj: dos, label: null };
		});
		return {
			d20,
			level: level ?? 0,
			rarity: rarity ?? "common",
			levelDC: base,
			dcModifier,
			ladder,
			start,
			esoteric: { label, total, outcomes },
			skills: [],
			lores: [],
			potential: [],
			notes: []
		};
	}

	/** The Diverse Lore card for this Exploit Vulnerability message, if one exists. */
	static _diverseLoreCard(evMessageId) {
		return game.messages.contents.find((m) => m.getFlag(Manager.id, FLAG)?.request?.evMessageId === evMessageId) ?? null;
	}

	static async _receiveDiverseLore(request) {
		const character = await fromUuid(request.characterUuid);
		const targetDoc = await fromUuid(request.tokenUuid);
		const creature = targetDoc?.actor ?? null;
		const page = await fromUuid(request.pageUuid);
		const evMessage = game.messages.get(request.evMessageId);
		const context = evMessage?.flags?.pf2e?.context;
		const roll = evMessage?.rolls?.[0];
		const fail = (why) => console.warn(`${Manager.id} | diverse lore request rejected: ${why}`, request);
		if (!character || !creature || !this._isBestiaryPage(page)) return fail("could not resolve character / creature / Bestiary page");
		if (!evMessage || context?.dc?.slug !== "exploit-vulnerability" || !roll) return fail("not an Exploit Vulnerability roll");
		if (evMessage.actor?.id !== character.id) return fail("the Exploit Vulnerability roll belongs to someone else");
		const targetActor = context.target?.actor ? fromUuidSync(context.target.actor) : null;
		const targetToken = context.target?.token ? fromUuidSync(context.target.token) : null;
		if ((targetToken?.actor ?? targetActor)?.id !== creature.id) return fail("the Exploit Vulnerability roll targeted another creature");
		if (!((roll.degreeOfSuccess ?? -1) >= 2)) return fail("Exploit Vulnerability was not a success");
		if (!character.itemTypes?.feat?.some((f) => f.slug === "diverse-lore")) return fail("no Diverse Lore feat");

		// One Diverse Lore request per Exploit Vulnerability roll.
		await this.markDiverseLoreSent(request.evMessageId);
		const existing = this._diverseLoreCard(request.evMessageId);
		if (existing) {
			this.openReview(existing);
			return;
		}

		await this.ensureNameRevealed(page);
		const key = this._countKey(character, page);
		// A rerolled Exploit Vulnerability (hero point) is the same use: it never adds to the count.
		const reroll = !!context.isReroll;
		const attempt = await this._writeCount(key, (n) => (reroll ? Math.max(n, 1) : n + 1));
		const label = character.skills?.["esoteric-lore"]?.label ?? this._t("diverseLore.esotericLore");
		const calc = this.diverseLoreCalc({
			total: roll.total,
			d20: roll.dice?.[0]?.total ?? null,
			level: creature.level,
			rarity: creature.rarity,
			dcModifier: this._esotericDCModifier(),
			label
		});
		const state = {
			mode: "diverseLore",
			status: "pending",
			attempt,
			calc,
			revealed: [],
			request: {
				...request,
				key,
				reroll,
				characterName: character.name,
				characterImg: character.img,
				creatureName: creature.name,
				creatureImg: targetDoc.texture?.src ?? creature.img
			}
		};
		const speakerToken = request.characterTokenUuid ? await fromUuid(request.characterTokenUuid) : null;
		const message = await ChatMessage.create({
			style: CONST.CHAT_MESSAGE_STYLES.OTHER,
			content: this.cardHtml(state),
			speaker: ChatMessage.getSpeaker({ actor: character, token: speakerToken ?? undefined }),
			whisper: ChatMessage.getWhisperRecipients("GM").map((u) => u.id),
			blind: true,
			// Part of Exploit Vulnerability: no new roll, no extra action.
			flags: { [Manager.id]: { [FLAG]: state, actionTracker: { hide: true } } }
		});
		if (message) this.openReview(message);
	}

	/* -------------------------------------------- */
	/*  Card (same tables as the GM's macro)        */
	/* -------------------------------------------- */

	static _outcomeCell(outcome) {
		if (!outcome) return "-";
		if (outcome.adj === outcome.base) return `<span style="color: ${DOS_COLORS[outcome.base]}">${DOS_LABELS[outcome.base]}</span>`;
		return `<span style="text-decoration: line-through;">${DOS_LABELS[outcome.base]}</span><br /><span style="color: ${DOS_COLORS[outcome.adj]}" data-tooltip="${esc(outcome.label ?? "")}">${DOS_LABELS[outcome.adj]}</span>`;
	}

	/** The card HTML; a pure function of the stored state (rebuilt on Clear count). */
	static cardHtml(state) {
		const { calc, attempt, request } = state;
		const t = (k, d) => this._t(`card.${k}`, d);
		const tPadding = "padding: 0.25em 0;";
		const tBorder = "border-top: 1px solid var(--color-border-medium); border-bottom: 1px solid var(--color-border-medium);";
		const tdStyle = `style="${tPadding}"`;
		const tdCStyle = `style="text-align: center; ${tPadding}"`;
		const hl = "background: rgba(255, 191, 0, 0.25);";
		const tdC = (on) => `style="text-align: center; ${tPadding}${on ? ` ${hl}` : ""}"`;
		const rollColor = calc.d20 === 20 ? "green" : calc.d20 === 1 ? "red" : "royalblue";
		const dcAt = (start, n) => {
			const idx = ladderIndex(start, n);
			return idx == null ? null : { idx, dc: calc.ladder[idx] };
		};
		const col = attempt - 1;

		let out = `<div class="vibe-rk-card">`;
		out += `<p style="margin: 0 0 0.25em;"><strong>${esc(request.characterName)}</strong> → <strong>${esc(request.creatureName)}</strong></p>`;
		out += `<p style="margin: 0 0 0.25em;">${t("asked")} <strong>${esc(this.pickLabel(request.pick))}</strong></p>`;
		out += `<p style="margin: 0 0 0.25em;">${t("attempt", { n: attempt, earlier: Math.max(attempt - 1, 0) })}</p>`;
		if (state.mode === "diverseLore") return out + this._diverseLoreBody(state, { t, tBorder, tdStyle, tdCStyle, tdC, dcAt, col }) + this._cardFooter(state, t);
		out += `<strong>Recall Knowledge</strong> (Roll: <span style="color: ${rollColor}">${calc.d20}</span>)`;
		out += `<br/><strong>vs. ${esc(request.creatureName)}</strong>`;

		// Identification skills against the 1st–4th attempt DCs.
		const primaryDCs = Array.from({ length: PRIMARY_COLS }, (_, c) => dcAt(calc.start, c + 1));
		out += `<table style="${tBorder}"><tr><td ${tdStyle}></td><td ${tdStyle}></td><td ${tdStyle}></td>`;
		out += primaryDCs.map((_, c) => `<th ${tdC(c === col)}>${ORDINALS[c]}</th>`).join("");
		out += `</tr><tr><th ${tdStyle}>${t("skill")}</th><td ${tdStyle}></td><td ${tdStyle}></td>`;
		out += primaryDCs.map((d, c) => `<th ${tdC(c === col)}>${d ? `DC ${d.dc}` : "-"}</th>`).join("");
		out += `</tr>`;
		if (!calc.skills.length) out += `<tr><td ${tdStyle} colspan="7"><em>${t("noSkill")}</em></td></tr>`;
		for (const s of calc.skills) {
			out += `<tr style="vertical-align: middle;"><th ${tdStyle}>${esc(s.label)}</th>`;
			out += `<td class="tags" style="display: revert; ${tPadding}"><div class="tag" style="background-color: ${RANK_COLORS[s.rank]}; white-space: nowrap">${RANK_NAMES[s.rank]?.[0] ?? "?"}</div></td>`;
			out += `<td ${tdStyle}><span style="color: ${rollColor}; text-align: center">${s.total}</span></td>`;
			out += primaryDCs.map((d, c) => `<td ${tdC(c === col)}>${d ? this._outcomeCell(s.outcomes[d.idx]) : "-"}</td>`).join("");
			out += `</tr>`;
			if (s.breakdown) out += `<tr><td ${tdStyle} colspan="7">${s.breakdown}</td></tr>`;
		}
		out += `</table>`;

		// Lore DCs (unspecific starts one step easier, specific two).
		out += `<table style="${tBorder}"><tr><th ${tdStyle}>${t("loreDCs")}</th>`;
		out += ORDINALS.map((o, c) => `<th ${tdC(c === col)}>${o}</th>`).join("");
		out += `</tr><tr><th ${tdStyle}>${t("unspecific")}</th>`;
		for (let c = 0; c < SPECIFIC_COLS; c++) {
			const d = c < UNSPECIFIC_COLS ? dcAt(calc.start - 1, c + 1) : null;
			out += `<td ${tdC(c === col)}>${d ? d.dc : "-"}</td>`;
		}
		out += `</tr><tr><th ${tdStyle}>${t("specific")}</th>`;
		for (let c = 0; c < SPECIFIC_COLS; c++) {
			const d = dcAt(calc.start - 2, c + 1);
			out += `<td ${tdC(c === col)}>${d ? d.dc : "-"}</td>`;
		}
		out += `</tr></table>`;

		// Lore skills.
		out += `<table style="${tBorder}"><tr><th ${tdStyle}>${t("loreSkill")}</th><th ${tdStyle}>${t("prof")}</th><th ${tdStyle}>${t("mod")}</th><th ${tdStyle}>${t("result")}</th></tr>`;
		if (!calc.lores.length) out += `<tr><td ${tdStyle} colspan="4"><em>${t("noLore")}</em></td></tr>`;
		for (const l of calc.lores) {
			out += `<tr><th ${tdStyle}>${esc(l.label)}</th>`;
			out += `<td class="tags" ${tdStyle}><div class="tag" style="background-color: ${RANK_COLORS[l.rank]}; white-space: nowrap">${RANK_NAMES[l.rank] ?? "?"}</div></td>`;
			out += `<td ${tdStyle}>${signed(l.modifier)}</td><td ${tdStyle}><span style="color: ${rollColor}">${l.total}</span></td></tr>`;
			if (l.breakdown) out += `<tr><td ${tdStyle} colspan="7">${l.breakdown}</td></tr>`;
		}
		out += `</table>`;

		// Recall Knowledge modifiers that never applied.
		if (calc.potential.length) {
			out += `<table style="font-size: 12px; ${tBorder}"><tr><th ${tdStyle}>${t("potential")}</th><th ${tdStyle}>${t("mod")}</th></tr>`;
			for (const m of calc.potential) {
				const label = m.source ? `@UUID[${m.source}]{${esc(m.label)}}` : esc(m.label);
				out += `<tr><td ${tdStyle}>${label}</td><td ${tdStyle}>${esc(m.signedValue)}</td></tr>`;
			}
			out += `</table>`;
		}
		for (const n of calc.notes) out += `<p>${esc(request.characterName)} has @UUID[${n.uuid}]{${esc(n.label)}}</p>`;

		// This attempt: every skill and Lore against the DC for the current count.
		out += `<p style="margin: 0.5em 0 0.25em;"><strong>${t("thisAttempt", { n: attempt })}</strong></p>`;
		const cur = dcAt(calc.start, attempt);
		out += `<table style="${tBorder}"><tr><th ${tdStyle}>${t("skill")}</th><th ${tdCStyle}>${t("result")}</th><th ${tdCStyle}>DC</th><th ${tdCStyle}>${t("outcome")}</th></tr>`;
		if (!calc.skills.length) out += `<tr><td ${tdStyle} colspan="4"><em>${t("noSkill")}</em></td></tr>`;
		for (const s of calc.skills) {
			out += `<tr><th ${tdStyle}>${esc(s.label)}</th><td ${tdCStyle}>${s.total}</td><td ${tdCStyle}>${cur ? cur.dc : "-"}</td><td ${tdCStyle}>${cur ? this._outcomeCell(s.outcomes[cur.idx]) : "-"}</td></tr>`;
		}
		out += `</table>`;
		if (calc.lores.length) {
			const un = dcAt(calc.start - 1, attempt);
			const sp = dcAt(calc.start - 2, attempt);
			const cell = (l, d) => (d ? `DC ${d.dc} ${this._outcomeCell(l.outcomes[d.idx])}` : "-");
			out += `<table style="${tBorder}"><tr><th ${tdStyle}>${t("loreSkill")}</th><th ${tdCStyle}>${t("result")}</th><th ${tdCStyle}>${t("unspecific")}</th><th ${tdCStyle}>${t("specific")}</th></tr>`;
			for (const l of calc.lores) {
				out += `<tr><th ${tdStyle}>${esc(l.label)}</th><td ${tdCStyle}>${l.total}</td><td ${tdCStyle}>${cell(l, un)}</td><td ${tdCStyle}>${cell(l, sp)}</td></tr>`;
			}
			out += `</table>`;
		}

		return out + this._cardFooter(state, t);
	}

	/** Diverse Lore card body: the Exploit Vulnerability total against the DC ladder. */
	static _diverseLoreBody(state, { t, tBorder, tdStyle, tdCStyle, tdC, dcAt, col }) {
		const { calc, attempt, request } = state;
		const d = (k, data) => this._t(`diverseLore.card.${k}`, data);
		const es = calc.esoteric;
		let out = `<p style="margin: 0.25em 0;"><strong>${d("heading")}</strong></p>`;
		out += `<p style="margin: 0 0 0.25em;">${d("result", { label: esc(es.label), total: es.total, d20: calc.d20 ?? "?" })}</p>`;
		if (request.reroll) out += `<p style="margin: 0 0 0.25em;"><em>${d("reroll")}</em></p>`;
		if (calc.dcModifier) out += `<p style="margin: 0 0 0.25em;"><em>${d("dcModifier", { mod: signed(calc.dcModifier) })}</em></p>`;

		// DC ladder for the 1st–6th attempt with this total's result.
		const dcs = ORDINALS.map((_, c) => dcAt(calc.start, c + 1));
		out += `<table style="${tBorder}"><tr><th ${tdStyle}>${d("attemptCol")}</th>`;
		out += dcs.map((_, c) => `<th ${tdC(c === col)}>${ORDINALS[c]}</th>`).join("");
		out += `</tr><tr><th ${tdStyle}>DC</th>`;
		out += dcs.map((x, c) => `<td ${tdC(c === col)}>${x ? x.dc : "-"}</td>`).join("");
		out += `</tr><tr><th ${tdStyle}>${esc(es.label)} ${es.total}</th>`;
		out += dcs.map((x, c) => `<td ${tdC(c === col)}>${x ? this._outcomeCell(es.outcomes[x.idx]) : "-"}</td>`).join("");
		out += `</tr></table>`;

		// This attempt.
		const cur = dcAt(calc.start, attempt);
		out += `<p style="margin: 0.5em 0 0.25em;"><strong>${t("thisAttempt", { n: attempt })}</strong></p>`;
		out += `<table style="${tBorder}"><tr><th ${tdStyle}>${t("skill")}</th><th ${tdCStyle}>${t("result")}</th><th ${tdCStyle}>DC</th><th ${tdCStyle}>${t("outcome")}</th></tr>`;
		out += `<tr><th ${tdStyle}>${esc(es.label)}</th><td ${tdCStyle}>${es.total}</td><td ${tdCStyle}>${cur ? cur.dc : "-"}</td><td ${tdCStyle}>${cur ? this._outcomeCell(es.outcomes[cur.idx]) : "-"}</td></tr>`;
		out += `</table>`;
		return out;
	}

	/** Status + GM buttons (both card kinds). */
	static _cardFooter(state, t) {
		let out = `<hr />`;
		if (state.status === "pending") {
			out += `<p><em>${t("pending")}</em></p>`;
			out += `<button type="button" data-vibe-rk-review><i class="fa-solid fa-brain"></i> ${t("review")}</button>`;
		} else if (state.status === "approved") {
			out += `<p><strong>${t("approved")}</strong></p><ul>${state.revealed.map((r) => `<li>${esc(r)}</li>`).join("")}</ul>`;
		} else if (state.status === "answered") {
			out += `<p><strong>${t("answered")}</strong></p>`;
		} else if (state.status === "denied") {
			out += `<p><strong>${t("denied")}</strong></p>`;
		}
		if (state.cleared) out += `<p><em>${t("cleared")}</em></p>`;
		out += `<button type="button" data-vibe-rk-clear data-tooltip="${esc(t("clearHint"))}"><i class="fa-solid fa-rotate-left"></i> ${t("clear")}</button>`;
		out += `</div>`;
		return out;
	}

	/** Best primary skill + best Lore for the current attempt (popup header). */
	static bestResults(state) {
		const { calc, attempt } = state;
		const pickBest = (list, start) => {
			const idx = ladderIndex(start, attempt);
			let best = null;
			for (const s of list) {
				const o = idx == null ? null : s.outcomes[idx];
				const score = (o ? o.adj : -1) * 1000 + s.total;
				if (!best || score > best.score) best = { score, label: s.label, total: s.total, dc: idx == null ? null : calc.ladder[idx], outcome: o };
			}
			return best;
		};
		if (calc.esoteric) return { skill: pickBest([calc.esoteric], calc.start), lore: null };
		return { skill: pickBest(calc.skills, calc.start), lore: pickBest(calc.lores, calc.start - 1) };
	}

	static openReview(message) {
		if (!game.user.isGM) return;
		const state = message?.getFlag?.(Manager.id, FLAG);
		if (!state || state.status !== "pending") return;
		const id = `vibe-rk-review-${message.id}`;
		const existing = foundry.applications.instances.get(id);
		if (existing) {
			existing.bringToFront?.();
			return;
		}
		const options = { id, messageId: message.id };
		if (state.mode === "diverseLore") options.window = { title: this._t("diverseLore.title.review"), icon: "fa-solid fa-book-skull" };
		new RecallKnowledgeReviewWindow(options).render({ force: true });
	}

	static async _tellPlayer(request, text) {
		await ChatMessage.create({
			content: `<div class="pf2e chat-card vibe-rk-player"><p>${esc(text)}</p></div>`,
			speaker: { alias: this._t("chat.speaker") },
			whisper: [request.userId]
		});
	}

	static async _setState(message, state) {
		await message.update({ content: this.cardHtml(state), [`flags.${Manager.id}.${FLAG}`]: state });
	}

	/**
	 * Approve: reveal the given entries and tell the player the categories. A
	 * Custom question may be closed with nothing revealed (answered out loud).
	 */
	static async approve(message, entryIds) {
		const state = message.getFlag(Manager.id, FLAG);
		if (!state || state.status !== "pending") {
			ui.notifications.warn(this._t("notify.alreadyAnswered"));
			return false;
		}
		const page = await fromUuid(state.request.pageUuid);
		if (!page) {
			ui.notifications.error(this._t("notify.pageGone"));
			return false;
		}
		const wanted = new Set(entryIds);
		const chosen = this.hiddenEntries(page).filter((e) => wanted.has(e.id));
		if (!chosen.length) {
			if (state.request.pick !== CUSTOM) return false;
			await this._setState(message, { ...state, status: "answered" });
			return true;
		}
		const update = {};
		for (const entry of chosen) for (const path of entry.paths) update[path] = true;
		await page.update(update);
		this._refreshBestiary();
		const revealed = chosen.map((e) => `${this._t(`group.${e.category}`)}: ${e.label}`);
		await this._setState(message, { ...state, status: "approved", revealed });
		await this._tellPlayer(state.request, this._t("chat.revealed", { name: this.displayName(page), list: this.summarize(chosen) }));
		return true;
	}

	static async deny(message) {
		const state = message.getFlag(Manager.id, FLAG);
		if (!state || state.status !== "pending") {
			ui.notifications.warn(this._t("notify.alreadyAnswered"));
			return false;
		}
		const page = fromUuidSync(state.request.pageUuid);
		await this._setState(message, { ...state, status: "denied" });
		await this._tellPlayer(state.request, this._t("chat.neutral", { name: page ? this.displayName(page) : state.request.creatureName }));
		return true;
	}

	/** Clear count: this attempt becomes attempt 1 (count saved as 1) and the card is recalculated. */
	static async clearCount(message) {
		const state = message.getFlag(Manager.id, FLAG);
		if (!state?.request?.key) return;
		await this._writeCount(state.request.key, () => 1);
		await this._setState(message, { ...state, attempt: 1, cleared: true });
		ui.notifications.info(this._t("notify.cleared", { name: state.request.characterName }));
	}

	static _onRenderChatMessage(message, html) {
		if (!game.user.isGM || !message.getFlag?.(Manager.id, FLAG)) return;
		const root = html?.jquery ? html[0] : html;
		root?.querySelector?.("[data-vibe-rk-review]")?.addEventListener("click", (event) => {
			event.preventDefault();
			this.openReview(message);
		});
		root?.querySelector?.("[data-vibe-rk-clear]")?.addEventListener("click", (event) => {
			event.preventDefault();
			const button = event.currentTarget;
			button.disabled = true;
			this.clearCount(message)
				.catch((error) => console.error(`${Manager.id} | recall-knowledge clear count failed`, error))
				.finally(() => (button.disabled = false));
		});
	}
}

/* -------------------------------------------- */
/*  Player window                               */
/* -------------------------------------------- */

const { HandlebarsApplicationMixin, ApplicationV2 } = foundry.applications.api;

class RecallKnowledgeWindow extends HandlebarsApplicationMixin(ApplicationV2) {
	constructor({ characterUuid, characterTokenUuid, tokenUuid, pageUuid, evMessageId = null, ...options } = {}) {
		super(options);
		this.characterUuid = characterUuid;
		this.characterTokenUuid = characterTokenUuid;
		this.tokenUuid = tokenUuid;
		this.pageUuid = pageUuid;
		/** Set = Diverse Lore (reuses this Exploit Vulnerability roll). */
		this.evMessageId = evMessageId;
		this.pick = "";
		this.busy = false;
		this._hookId = null;
	}

	static DEFAULT_OPTIONS = {
		id: WINDOW_ID,
		classes: ["vibe-recall-knowledge"],
		window: {
			icon: "fa-solid fa-brain",
			title: "pf2e-vibemodulerp.recallKnowledge.title.window",
			resizable: false
		},
		position: { width: 360, height: "auto" },
		actions: {
			ask: RecallKnowledgeWindow.#onAsk,
			cancel: RecallKnowledgeWindow.#onCancel
		}
	};

	static PARTS = {
		body: { template: WINDOW_TEMPLATE, root: true }
	};

	get page() {
		return fromUuidSync(this.pageUuid);
	}

	async _prepareContext(options) {
		const context = await super._prepareContext(options);
		const character = fromUuidSync(this.characterUuid);
		const tokenDoc = fromUuidSync(this.tokenUuid);
		const page = this.page;
		if (!character || !tokenDoc || !page) return Object.assign(context, { missing: true });
		const entries = RecallKnowledgeTool.entries(page);
		const hiddenCats = new Set(entries.filter((e) => !e.revealed).map((e) => e.category));
		if (this.pick && this.pick !== CUSTOM && !hiddenCats.has(this.pick)) this.pick = "";
		const options_ = ASKABLE.filter((c) => entries.some((e) => e.category === c)).map((c) => ({
			key: c,
			label: RecallKnowledgeTool._t(`category.${c}`),
			known: !hiddenCats.has(c),
			selected: this.pick === c
		}));
		return Object.assign(context, {
			missing: false,
			character: { name: character.name },
			creature: { name: RecallKnowledgeTool.displayName(page), img: tokenDoc.texture?.src },
			options: options_,
			customSelected: this.pick === CUSTOM,
			noPick: !this.pick,
			canAsk: !this.busy && !!this.pick,
			busy: this.busy,
			byLine: RecallKnowledgeTool._t(this.evMessageId ? "diverseLore.window.by" : "window.by", { name: character.name }),
			hint: RecallKnowledgeTool._t(this.evMessageId ? "diverseLore.window.hint" : "window.secretHint"),
			askLabel: RecallKnowledgeTool._t(this.evMessageId ? "diverseLore.window.ask" : "window.ask")
		});
	}

	_onFirstRender(context, options) {
		super._onFirstRender?.(context, options);
		this._hookId = Hooks.on("updateJournalEntryPage", (page) => {
			if (page.uuid === this.pageUuid && !this.busy && this.rendered) this.render();
		});
	}

	_onClose(options) {
		super._onClose?.(options);
		if (this._hookId != null) Hooks.off("updateJournalEntryPage", this._hookId);
		this._hookId = null;
	}

	_onRender(context, options) {
		super._onRender?.(context, options);
		const root = this.element;
		root.querySelector("select[name='pick']")?.addEventListener("change", (event) => {
			this.pick = event.currentTarget.value;
			const button = root.querySelector("button[data-action='ask']");
			if (button) button.disabled = this.busy || !this.pick;
		});
		root.addEventListener("keydown", (event) => {
			if (event.key === "Enter" && event.target?.matches?.("input, select")) event.preventDefault();
		});
	}

	static async #onAsk() {
		if (this.busy || !this.pick) return;
		if (!this.page || !fromUuidSync(this.tokenUuid) || !fromUuidSync(this.characterUuid)) {
			ui.notifications.warn(RecallKnowledgeTool._t("notify.notInBestiary"));
			return;
		}
		this.busy = true;
		this.render();
		let sent = false;
		try {
			sent = await RecallKnowledgeTool.ask({
				characterUuid: this.characterUuid,
				characterTokenUuid: this.characterTokenUuid,
				tokenUuid: this.tokenUuid,
				pageUuid: this.pageUuid,
				pick: this.pick,
				evMessageId: this.evMessageId
			});
		} catch (error) {
			console.error(`${Manager.id} | recall-knowledge ask failed`, error);
			ui.notifications.error(RecallKnowledgeTool._t("notify.askFailed"));
		} finally {
			this.busy = false;
		}
		if (sent) this.close();
		else if (this.rendered) this.render();
	}

	static #onCancel() {
		return this.close();
	}
}

/* -------------------------------------------- */
/*  GM review popup                             */
/* -------------------------------------------- */

class RecallKnowledgeReviewWindow extends HandlebarsApplicationMixin(ApplicationV2) {
	constructor({ messageId, ...options } = {}) {
		super(options);
		this.messageId = messageId;
		/** Checked entry ids; null until first context (then seeded from the pick). */
		this.checked = null;
		this.busy = false;
		this._hookIds = [];
	}

	static DEFAULT_OPTIONS = {
		classes: ["vibe-rk-review"],
		window: {
			icon: "fa-solid fa-brain",
			title: "pf2e-vibemodulerp.recallKnowledge.title.review",
			resizable: true
		},
		position: { width: 640, height: "auto" },
		actions: {
			toggle: RecallKnowledgeReviewWindow.#onToggle,
			toggleGroup: RecallKnowledgeReviewWindow.#onToggleGroup,
			approve: RecallKnowledgeReviewWindow.#onApprove,
			deny: RecallKnowledgeReviewWindow.#onDeny,
			later: RecallKnowledgeReviewWindow.#onLater
		}
	};

	static PARTS = {
		body: { template: REVIEW_TEMPLATE, root: true }
	};

	get message() {
		return game.messages.get(this.messageId) ?? null;
	}

	get state() {
		return this.message?.getFlag(Manager.id, FLAG) ?? null;
	}

	/** One random non-fake hidden entry of the asked category (none for Custom). */
	_seed(hidden, pick) {
		const checked = new Set();
		if (!pick || pick === CUSTOM) return checked;
		const pool = hidden.filter((e) => e.category === pick && !e.fake);
		if (pool.length) checked.add(pool[Math.floor(Math.random() * pool.length)].id);
		return checked;
	}

	_degreeText(outcome) {
		if (!outcome) return { text: "-", cls: "" };
		return { text: game.i18n.localize(`PF2E.Check.Result.Degree.Check.${DOS[outcome.adj]}`), cls: `rk-${DOS[outcome.adj]}` };
	}

	async _prepareContext(options) {
		const context = await super._prepareContext(options);
		const state = this.state;
		const page = state ? fromUuidSync(state.request.pageUuid) : null;
		if (!state || !page) return Object.assign(context, { missing: true });
		const request = state.request;
		const all = RecallKnowledgeTool.entries(page).filter((e) => e.category !== "name");
		const hidden = all.filter((e) => !e.revealed);
		if (!this.checked) this.checked = this._seed(hidden, request.pick);
		const hiddenIds = new Set(hidden.map((e) => e.id));
		for (const id of [...this.checked]) if (!hiddenIds.has(id)) this.checked.delete(id);

		const order = request.pick && request.pick !== CUSTOM ? [request.pick, ...ASKABLE.filter((c) => c !== request.pick)] : ASKABLE;
		const groups = order.map((c) => {
			const entries = all.filter((e) => e.category === c).map((e) => ({ ...e, checked: this.checked.has(e.id) }));
			const open = entries.filter((e) => !e.revealed);
			return {
				key: c,
				label: RecallKnowledgeTool._t(`group.${c}`),
				asked: c === request.pick,
				entries,
				hiddenCount: open.length,
				allChecked: open.length > 0 && open.every((e) => e.checked)
			};
		}).filter((g) => g.hiddenCount > 0);
		const best = RecallKnowledgeTool.bestResults(state);
		const custom = request.pick === CUSTOM;
		return Object.assign(context, {
			missing: false,
			request,
			attempt: state.attempt,
			d20: state.calc.d20,
			rollLine: state.mode === "diverseLore"
				? RecallKnowledgeTool._t("diverseLore.review.rollLine", { total: state.calc.esoteric?.total ?? "?", attempt: state.attempt })
				: RecallKnowledgeTool._t("review.rollLine", { d20: state.calc.d20, attempt: state.attempt }),
			pickLabel: RecallKnowledgeTool.pickLabel(request.pick),
			custom,
			askedGone: !custom && !groups.some((g) => g.asked),
			bestSkill: best.skill ? { ...best.skill, degree: this._degreeText(best.skill.outcome) } : null,
			bestLore: best.lore ? { ...best.lore, degree: this._degreeText(best.lore.outcome) } : null,
			groups,
			count: this.checked.size,
			approveLabel: RecallKnowledgeTool._t(custom && !this.checked.size ? "review.done" : "review.approve"),
			canApprove: !this.busy && (this.checked.size > 0 || custom),
			busy: this.busy
		});
	}

	_onFirstRender(context, options) {
		super._onFirstRender?.(context, options);
		const rerender = (doc) => {
			if (!this.rendered || this.busy) return;
			if (doc?.documentName === "ChatMessage") {
				if (doc.id !== this.messageId) return;
				if (this.state?.status !== "pending") return void this.close();
			}
			this.render();
		};
		this._hookIds = [
			["updateJournalEntryPage", Hooks.on("updateJournalEntryPage", rerender)],
			["updateChatMessage", Hooks.on("updateChatMessage", rerender)],
			["deleteChatMessage", Hooks.on("deleteChatMessage", (doc) => {
				if (doc.id === this.messageId) this.close();
			})]
		];
	}

	_onClose(options) {
		super._onClose?.(options);
		for (const [hook, id] of this._hookIds) Hooks.off(hook, id);
		this._hookIds = [];
	}

	/** Update chips/footer in place (no re-render, keeps scroll position). */
	_sync() {
		const root = this.element;
		if (!root) return;
		root.querySelectorAll(".rk-chip[data-entry]").forEach((chip) => {
			const on = this.checked.has(chip.dataset.entry);
			chip.classList.toggle("rk-on", on);
			chip.setAttribute("aria-pressed", on ? "true" : "false");
		});
		root.querySelectorAll(".rk-card[data-group]").forEach((card) => {
			const chips = [...card.querySelectorAll(".rk-chip[data-entry]")];
			const all = chips.length > 0 && chips.every((c) => this.checked.has(c.dataset.entry));
			card.querySelector("[data-action='toggleGroup']")?.classList.toggle("rk-on", all);
			card.classList.toggle("rk-has-pick", chips.some((c) => this.checked.has(c.dataset.entry)));
		});
		const custom = this.state?.request?.pick === CUSTOM;
		const count = root.querySelector(".rk-count");
		if (count) count.textContent = RecallKnowledgeTool._t("review.count", { count: this.checked.size });
		const approve = root.querySelector("button[data-action='approve']");
		if (approve) {
			approve.disabled = this.busy || (!this.checked.size && !custom);
			const label = approve.querySelector(".rk-label");
			if (label) label.textContent = RecallKnowledgeTool._t(custom && !this.checked.size ? "review.done" : "review.approve");
		}
	}

	_onRender(context, options) {
		super._onRender?.(context, options);
		this._sync();
	}

	static #onToggle(event, target) {
		const id = target.dataset.entry;
		if (!id || this.busy) return;
		if (this.checked.has(id)) this.checked.delete(id);
		else this.checked.add(id);
		this._sync();
	}

	static #onToggleGroup(event, target) {
		if (this.busy) return;
		const card = target.closest(".rk-card");
		const ids = [...card.querySelectorAll(".rk-chip[data-entry]")].map((c) => c.dataset.entry);
		const all = ids.length > 0 && ids.every((id) => this.checked.has(id));
		for (const id of ids) {
			if (all) this.checked.delete(id);
			else this.checked.add(id);
		}
		this._sync();
	}

	static async #onApprove() {
		if (this.busy) return;
		const message = this.message;
		if (!message) return this.close();
		this.busy = true;
		this._sync();
		let done = false;
		try {
			done = await RecallKnowledgeTool.approve(message, [...this.checked]);
		} catch (error) {
			console.error(`${Manager.id} | recall-knowledge approve failed`, error);
			ui.notifications.error(RecallKnowledgeTool._t("notify.approveFailed"));
		} finally {
			this.busy = false;
		}
		if (done || this.state?.status !== "pending") this.close();
		else if (this.rendered) this.render();
	}

	static async #onDeny() {
		if (this.busy) return;
		const message = this.message;
		if (!message) return this.close();
		this.busy = true;
		try {
			await RecallKnowledgeTool.deny(message);
		} catch (error) {
			console.error(`${Manager.id} | recall-knowledge deny failed`, error);
		} finally {
			this.busy = false;
		}
		this.close();
	}

	static #onLater() {
		return this.close();
	}
}
