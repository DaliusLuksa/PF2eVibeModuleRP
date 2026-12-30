import { Manager } from "../core/manager.js";
import { rememberWindowPosition } from "../core/window-positions.js";
import { ActionTrackerTool } from "./action-tracker.js";
import { DyingAutomationTool } from "./dying-automation.js";

const MODULE_ROOT = "modules/pf2e-vibemodulerp";
const FLAG_KEY = "partyHub";
const SIDES = ["left", "right"];
// Column sections, top to bottom. `type` = item system.actionType.value.
const SECTIONS = [
	{ type: "action", titleKey: "actions", emptyKey: "noActions" },
	// Reactions always show the system's classic reaction glyph (pf2e getActionIcon map).
	{ type: "reaction", titleKey: "reactions", emptyKey: "noReactions", icon: "systems/pf2e/icons/actions/Reaction.webp" },
	{ type: "free", titleKey: "freeActions", emptyKey: "noFreeActions" }
];
// Inventory "Create Item" panel: the item types the sheet's per-section "+"
// buttons create (same list — no Shield, user choice), in the sheet's section
// order, with the system's placeholder name key (PF2E.NewPlaceholders.<X>).
const CREATE_ITEM_TYPES = ["weapon", "armor", "equipment", "consumable", "ammo", "treasure", "backpack"];
const CREATE_ITEM_PLACEHOLDERS = {
	weapon: "Weapon",
	armor: "Armor",
	equipment: "Equipment",
	consumable: "Consumable",
	ammo: "Ammo",
	treasure: "Treasure",
	backpack: "Backpack"
};
// Custom Actions section (end of the Actions tab): our own actions, shown to
// every character that has `feat` (by slug — never an actor id, ids differ
// between worlds). kind "meleeStrike" = one Strike with a held melee weapon
// at the picked MAP against the single target; `useFeat` = the feat whose
// Use card is posted; `markUsed` = used-flag slugs set on use (reset at
// the actor's turn start like every other action; empty = never marked, no
// toggle); `skipFirstVariant` = no MAP-free button; `targetConditions` = the
// target needs at least one of these conditions; `rollOption` = the feat's
// toggle switched ON before the Strike; `freeOnHit` = action slug whose
// next check this turn the Action Tracker logs as free when the Strike hits.
const CUSTOM_ACTIONS = [
	{
		id: "slam-dunk",
		feat: "slam-down",
		nameKey: "partyHub.custom.slamDunk",
		cost: 2,
		kind: "meleeStrike",
		useFeat: "slam-down",
		markUsed: ["slam-dunk", "slam-down"],
		// On a hit (success / crit success, flat checks ignored — the table
		// handles those) the next Trip this turn is free in the Action Tracker.
		freeOnHit: "trip"
	},
	{
		// Fighter 6 press action: only with a multiple attack penalty (no first
		// MAP button), target must be grabbed / prone / restrained, and the
		// feat's own strike-damage toggle is switched ON before the roll.
		id: "advantageous-assault",
		feat: "advantageous-assault",
		nameKey: "partyHub.custom.advantageousAssault",
		cost: 1,
		kind: "meleeStrike",
		useFeat: "advantageous-assault",
		markUsed: [],
		skipFirstVariant: true,
		targetConditions: ["grabbed", "prone", "restrained"],
		rollOption: { domain: "strike-damage", option: "advantageous-assault" }
	}
];
// Per-column tab buttons above the swappable content (header part stays fixed).
const TABS = [
	{ id: "actions", labelKey: "tabActions", icon: "fa-solid fa-hand-fist" },
	{ id: "inventory", labelKey: "tabInventory", icon: "fa-solid fa-sack" },
	// Only shown for real spellcasters (_hasSpells).
	{ id: "spells", labelKey: "tabSpells", icon: "fa-solid fa-wand-sparkles" },
	// The sheet's Proficiencies tab (characters only).
	{ id: "skills", labelKey: "tabSkills", icon: "fa-solid fa-list-check" },
	// The sheet's Feats tab (characters only).
	{ id: "feats", labelKey: "tabFeats", icon: "fa-solid fa-medal" }
];
// Spells tab sub-tabs = the sheet's spellcasting sub-nav (tabs/spellcasting.hbs):
// collections grouped like CharacterSheetPF2e#getData (category "items" →
// activations, "ritual" → rituals, everything else → known spells).
const SPELL_TABS = [
	{ id: "known-spells", labelKey: "PF2E.Actor.Character.Spellcasting.Tab.KnownSpells" },
	{ id: "rituals", labelKey: "PF2E.Actor.Character.Spellcasting.Tab.Rituals" },
	{ id: "activations", labelKey: "PF2E.Actor.Character.Spellcasting.Tab.Activations" }
];

/**
 * Party Hub.
 *
 * One window showing two assigned characters side by side (left / right).
 * Assignment is per user (user-scope setting `party-hub.assignments` =
 * `{left: actorId, right: actorId}`), picked in a small dialog from the
 * window's gear button, so nothing is hardcoded and every server/player
 * picks their own pair.
 *
 * v1 sections per column:
 *  - Header: portrait (actor img) + name + HP bar (current/max) + Temp HP bar.
 *  - Actions / Reactions / Free Actions sections: action/feat items by
 *    system.actionType.value (no strikes, spells or passives), deduped by slug. Name → item sheet, image →
 *    post to chat (`item.toMessage`), Use → the system's own "Use" path
 *    (`game.pf2e.rollItemMacro`, i.e. createUseActionMessage incl. self-effect
 *    button and frequency) AND marks the action used. Used actions render
 *    crossed out with a +/- toggle like expended prepared spells.
 *
 * Used state lives in an actor flag `flags.<module>.partyHub.used` =
 * `{<slug>: true}` so every client sees the same thing. Owners write it on
 * Use / toggle; the active GM clears it at the start of that actor's turn
 * (`pf2e.startTurn`, GM-side) and for all combatants when a combat ends.
 */
export class PartyHubTool {
	static id = "party-hub";
	static category = "party-hub";
	static enabledDefault = true;

	static settings = [
		{
			key: "assignments",
			scope: "user",
			config: false,
			type: Object,
			default: {}
		},
		{
			// HP bar color thresholds (% of max HP), per user: <= low → red,
			// <= mid → orange, above → green. Edited in the hub's settings view.
			key: "hpThresholds",
			scope: "user",
			config: false,
			type: Object,
			default: { mid: 50, low: 25 }
		},
		{
			// Hide a character's whole IWR box when it has no immunity, weakness
			// or resistance at all (per user, hub settings view).
			key: "hideEmptyIwr",
			scope: "user",
			config: false,
			type: Boolean,
			default: false
		},
		{
			// "Minimized IWRs": no separate IWR box — one line per NON-empty kind
			// at the bottom of the defense box (per user, hub settings view).
			key: "minimizedIwr",
			scope: "user",
			config: false,
			type: Boolean,
			default: false
		},
		{
			// Actions tab: hide Attacks / Actions / Reactions / Free Actions
			// sections that have nothing in them (per user, hub settings view).
			key: "hideEmptySections",
			scope: "user",
			config: false,
			type: Boolean,
			default: false
		},
		{
			// Spells tab: always show the Known Spells / Rituals / Activations
			// sub-tab buttons, even empty ones (per user, hub settings view).
			key: "alwaysShowSpellTabs",
			scope: "user",
			config: false,
			type: Boolean,
			default: false
		},
		{
			// Actions / Spells tabs: the section title + roll-option toggles stay
			// fixed at the top instead of scrolling away (per user, hub settings view).
			key: "lockToggles",
			scope: "user",
			config: false,
			type: Boolean,
			default: false
		},
		{
			// Spells tab: clicking a spell name expands its details under the row.
			// Off = one at a time (opening another closes the previous one); on =
			// several stay open until the tab changes or the hub is reopened.
			key: "keepSpellDetailsOpen",
			scope: "user",
			config: false,
			type: Boolean,
			default: false
		},
		{
			// Players only: roll initiative for the assigned characters as soon as
			// they're in the current encounter without initiative (the moment the
			// hub's initiative d20 lights up). GM clients never auto-roll. Off by default.
			key: "autoRollInitiative",
			scope: "user",
			config: false,
			type: Boolean,
			default: false
		},
		{
			// Players only: at the start of an assigned dying character's turn, roll
			// the recovery check (or post the Heroic Recovery card when they have
			// Hero Points). Results are applied by Dying Automation. Off by default.
			key: "autoRecovery",
			scope: "user",
			config: false,
			type: Boolean,
			default: false
		},
		{
			// Players only: when a new chat message's pf2e-toolbelt Target Helper
			// list includes an assigned character, roll its save (Fortitude /
			// Reflex / Will) through the row's own dice button. Off by default.
			key: "autoSaves",
			scope: "user",
			config: false,
			type: Boolean,
			default: false
		},
		{
			// Window width per layout ({single, double} px), per user: the hub
			// narrows itself when only one character is assigned and widens
			// again for two, each time back to the width last used for it.
			key: "layoutWidths",
			scope: "user",
			config: false,
			type: Object,
			default: {}
		}
	];

	static HP_THRESHOLD_DEFAULTS = { mid: 50, low: 25 };

	/** Default window width per layout (one character / two side by side). */
	static LAYOUT_WIDTH_DEFAULTS = { single: 440, double: 640 };

	static _window = null;

	/** Which view the hub window shows: "main" (columns) or "settings". */
	static _view = "main";

	/** Per-column panel shown in place of the column body: null | "rest" | "coins". */
	static _sidePanels = { left: null, right: null };

	/** Per-column coins-panel form state (survives live re-renders). */
	static _coinDrafts = { left: null, right: null };

	/** Double-submit guard per column while a coins update is in flight. */
	static _coinBusy = { left: false, right: false };

	/** Inventory search term per column (session only, survives live re-renders). */
	static _invSearch = { left: "", right: "" };

	/** Columns whose scroll should NOT be restored on the next render (tab switched). */
	static _scrollReset = {};

	/** Active tab per column (session only — every open starts on Actions). */
	static _tabs = { left: "actions", right: "actions" };

	/** Per-column closed tab area (click the active tab again; session only, open on every window open). */
	static _collapsed = { left: false, right: false };

	/** Reload weapons whose inline ammo dropdown is open, as "actorId:itemId" (session only). */
	static _reloadOpen = new Set();

	/** Ammo rows (loaded rounds / dropdown choices) with their description expanded (session only). */
	static _reloadDescOpen = new Set();

	/** Rendered description HTML per expanded ammo row key (no flicker on live re-renders). */
	static _reloadDescCache = new Map();

	/** Scroll position of each open ammo dropdown, "actorId:itemId" → px (session only). */
	static _reloadListScroll = new Map();

	/** Per-column Spells sub-tab (session only, reset to Known Spells on open). */
	static _spellTabs = { left: "known-spells", right: "known-spells" };

	/**
	 * Spell rows with their details expanded, per column (row keys from `_spellRowKey`).
	 * Session only: cleared on window open and on every tab / Spells sub-tab switch.
	 */
	static _spellDescOpen = { left: new Set(), right: new Set() };

	/** Rendered summary HTML per "side|rowKey" (no flicker on live re-renders). */
	static _spellDescCache = new Map();

	/* -------------------------------------------- */
	/*  Lifecycle                                   */
	/* -------------------------------------------- */

	static init() {
		this._ensureStylesheet();
		game.keybindings.register(Manager.id, "openPartyHub", {
			name: Manager.localize("partyHub.keybindName"),
			hint: Manager.localize("partyHub.keybindHint"),
			uneditable: [],
			editable: [{ key: "KeyP", modifiers: ["Control", "Alt"] }],
			onDown: () => {
				if (Manager.isEnabled(this.id)) this._toggleWindow();
			},
			restricted: false,
			precedence: CONST.KEYBINDING_PRECEDENCE.NORMAL
		});
	}

	static ready() {
		Hooks.on("updateActor", (actor) => {
			if (this._isAssigned(actor)) this._render();
		});
		const onItem = (item) => {
			if (this._isAssigned(item?.parent)) this._render();
		};
		Hooks.on("createItem", onItem);
		Hooks.on("updateItem", onItem);
		Hooks.on("deleteItem", onItem);
		Hooks.on("deleteActor", (actor) => {
			if (this._isAssigned(actor)) this._render();
		});

		// Turn-start reset (fires on the active GM only — single writer).
		Hooks.on("pf2e.startTurn", (combatant) => this._clearCombatant(combatant));
		// Combat end (stop or delete) → clear every combatant's used marks.
		Hooks.on("updateCombat", (combat, change) => {
			if ("round" in (change ?? {}) && !combat.started) this._clearCombat(combat);
		});
		Hooks.on("deleteCombat", (combat) => this._clearCombat(combat));
		// Initiative d20 enabled state follows the encounter (sheet's toggleInitiativeLink).
		const onEncounter = () => {
			if (this._window?.rendered) this._render();
		};
		for (const hook of ["createCombat", "updateCombat", "deleteCombat", "createCombatant", "updateCombatant", "deleteCombatant"]) {
			Hooks.on(hook, onEncounter);
		}
		// Auto roll initiative (players only): check whenever the encounter changes,
		// plus once now for a world loaded mid-encounter.
		for (const hook of ["createCombat", "updateCombat", "createCombatant", "updateCombatant"]) {
			Hooks.on(hook, () => this._scheduleAutoInitiative());
		}
		this._scheduleAutoInitiative();
		// Auto roll recovery checks (players only): start of an assigned dying character's turn.
		Hooks.on("combatTurnChange", (combat, previous, current) => this._autoRecovery(combat, current));
		// Auto roll saves (players only): new messages whose Target Helper list has an
		// assigned character. Updates re-check them (targets set after posting).
		Hooks.on("createChatMessage", (message) => this._queueAutoSaves(message, true));
		Hooks.on("updateChatMessage", (message) => this._queueAutoSaves(message, false));
		console.log(`${Manager.id} | party-hub ready`);
	}

	/**
	 * Manifest stylesheets are emitted as <link> tags by the SERVER from the
	 * manifest it read at startup, so a stylesheet newly added to module.json
	 * is missing until a full Foundry restart (a world reload is not enough).
	 * Inject it ourselves when the server didn't, so the window never renders
	 * unstyled. No-op once the manifest link is present.
	 */
	static _ensureStylesheet() {
		try {
			const href = `${MODULE_ROOT}/styles/party-hub.css`;
			const present = [...document.querySelectorAll('link[rel="stylesheet"]')].some((l) =>
				l.getAttribute("href")?.includes("party-hub.css")
			);
			if (present) return;
			const link = document.createElement("link");
			link.rel = "stylesheet";
			link.type = "text/css";
			link.href = href;
			document.head.appendChild(link);
			console.log(`${Manager.id} | party-hub stylesheet injected at runtime (manifest link missing — restart Foundry to load it normally)`);
		} catch (error) {
			console.warn(`${Manager.id} | party-hub stylesheet injection failed`, error);
		}
	}

	/* -------------------------------------------- */
	/*  Window management                           */
	/* -------------------------------------------- */

	static _openWindow() {
		if (!this._window) this._window = new PartyHubWindow();
		if (!this._window.rendered) {
			this._view = "main";
			this._tabs = { left: "actions", right: "actions" };
			this._collapsed = { left: false, right: false };
			this._spellTabs = { left: "known-spells", right: "known-spells" };
			this._clearSpellDesc();
			this._sidePanels = { left: null, right: null };
			this._coinDrafts = { left: null, right: null };
			this._invSearch = { left: "", right: "" };
		}
		this._window.render({ force: true }).catch((error) =>
			console.warn(`${Manager.id} | could not open the party hub`, error)
		);
	}

	static _closeWindow() {
		if (this._window) {
			this._window.close().catch(() => null);
			this._window = null;
		}
	}

	static _toggleWindow() {
		if (this._window?.rendered) this._closeWindow();
		else this._openWindow();
	}

	static _render() {
		// Live updates never re-render the settings view (would wipe unsaved edits).
		// Column panels keep their form state in _coinDrafts, so they're safe.
		if (this._view !== "main") return;
		try {
			if (this._window?.rendered) this._window.render({ focus: false })?.catch?.((error) => this._logRenderError(error));
		} catch (error) {
			this._logRenderError(error);
		}
	}

	/* -------------------------------------------- */
	/*  Assignment                                  */
	/* -------------------------------------------- */

	static _assignments() {
		try {
			const value = Manager.setting(this.id, "assignments");
			return value && typeof value === "object" ? value : {};
		} catch {
			return {};
		}
	}

	static _assignedActor(side) {
		const id = this._assignments()[side];
		return id ? (game.actors.get(id) ?? null) : null;
	}

	/**
	 * One of this user's hub characters (either side), open window or not —
	 * for the automations that must work with the hub closed. `_isAssigned`
	 * below is only for re-render triggers and is false while it's closed.
	 */
	static _isHubCharacter(actor) {
		if (!actor) return false;
		const assigned = this._assignments();
		return SIDES.some((side) => assigned[side] && assigned[side] === actor.id);
	}

	static _isAssigned(actor) {
		if (!actor || !this._window?.rendered) return false;
		const assigned = this._assignments();
		return SIDES.some((side) => assigned[side] && assigned[side] === actor.id);
	}

	/** Actors this user may assign: characters/NPCs they own (GM: all). */
	static _assignableActors() {
		return game.actors
			.filter((a) => ["character", "npc", "familiar"].includes(a.type) && (game.user.isGM || a.isOwner))
			.sort((a, b) => a.name.localeCompare(b.name));
	}

	/* -------------------------------------------- */
	/*  Settings view (in-window, via the gear)     */
	/* -------------------------------------------- */

	/** Switch the hub window between the columns and the settings view. */
	static _setView(view) {
		this._view = view === "settings" ? "settings" : "main";
		if (!this._window) return this._openWindow();
		this._window.render({ force: true, focus: false })?.catch?.(() => null);
	}

	static _toggleSettings() {
		this._setView(this._view === "settings" ? "main" : "settings");
	}

	/** Saved HP thresholds, sanitized: 0 ≤ low < mid ≤ 100 (else defaults). */
	static _hpThresholds() {
		const defaults = this.HP_THRESHOLD_DEFAULTS;
		let saved = {};
		try {
			saved = Manager.setting(this.id, "hpThresholds") ?? {};
		} catch {
			/* not registered yet */
		}
		const mid = Number(saved.mid);
		const low = Number(saved.low);
		const valid = Number.isFinite(mid) && Number.isFinite(low) && low >= 0 && mid <= 100 && low < mid;
		return valid ? { mid, low } : { ...defaults };
	}

	static _settingsContext() {
		const assigned = this._assignments();
		const actors = this._assignableActors();
		const options = (side) =>
			actors.map((a) => ({ id: a.id, name: a.name, selected: assigned[side] === a.id }));
		return {
			sides: [
				{ key: "left", label: Manager.localize("partyHub.leftLabel"), options: options("left") },
				{ key: "right", label: Manager.localize("partyHub.rightLabel"), options: options("right") }
			],
			hp: this._hpThresholds(),
			hpDefaults: this.HP_THRESHOLD_DEFAULTS,
			hideEmptyIwr: this._hideEmptyIwr(),
			minimizedIwr: this._flagSetting("minimizedIwr"),
			hideEmptySections: this._flagSetting("hideEmptySections"),
			alwaysShowSpellTabs: this._flagSetting("alwaysShowSpellTabs"),
			lockToggles: this._flagSetting("lockToggles"),
			keepSpellDetailsOpen: this._flagSetting("keepSpellDetailsOpen"),
			// GM clients never auto-roll: the checkbox is shown to them disabled and unticked.
			autoInitiativeLocked: game.user.isGM,
			autoRollInitiative: !game.user.isGM && this._flagSetting("autoRollInitiative"),
			autoRecovery: !game.user.isGM && this._flagSetting("autoRecovery"),
			autoSaves: !game.user.isGM && this._flagSetting("autoSaves")
		};
	}

	static _hideEmptyIwr() {
		return this._flagSetting("hideEmptyIwr");
	}

	/** A boolean hub setting (false until registered). */
	static _flagSetting(key) {
		try {
			return !!Manager.setting(this.id, key);
		} catch {
			return false;
		}
	}

	/** Save the settings form (assignments + HP thresholds), then back to the columns. */
	static async _saveSettings(form) {
		const el = form?.elements;
		if (!el) return;
		const mid = Math.round(Number(el.hpMid?.value));
		const low = Math.round(Number(el.hpLow?.value));
		if (!Number.isFinite(mid) || !Number.isFinite(low) || low < 0 || mid > 100 || low >= mid) {
			ui.notifications.warn(Manager.localize("partyHub.settings.thresholdInvalid"));
			return;
		}
		await game.settings.set(Manager.id, `${this.id}.assignments`, {
			left: el.left?.value || null,
			right: el.right?.value || null
		});
		await game.settings.set(Manager.id, `${this.id}.hpThresholds`, { mid, low });
		// Disabled (Minimized IWRs ticked) → keep its saved value for when minimized is turned off.
		if (el.hideEmptyIwr && !el.hideEmptyIwr.disabled) {
			await game.settings.set(Manager.id, `${this.id}.hideEmptyIwr`, !!el.hideEmptyIwr.checked);
		}
		await game.settings.set(Manager.id, `${this.id}.minimizedIwr`, !!el.minimizedIwr?.checked);
		await game.settings.set(Manager.id, `${this.id}.hideEmptySections`, !!el.hideEmptySections?.checked);
		await game.settings.set(Manager.id, `${this.id}.alwaysShowSpellTabs`, !!el.alwaysShowSpellTabs?.checked);
		await game.settings.set(Manager.id, `${this.id}.lockToggles`, !!el.lockToggles?.checked);
		await game.settings.set(Manager.id, `${this.id}.keepSpellDetailsOpen`, !!el.keepSpellDetailsOpen?.checked);
		if (el.autoRollInitiative && !el.autoRollInitiative.disabled) {
			await game.settings.set(Manager.id, `${this.id}.autoRollInitiative`, !!el.autoRollInitiative.checked);
			this._scheduleAutoInitiative(); // turned on mid-encounter → roll now
		}
		if (el.autoRecovery && !el.autoRecovery.disabled) {
			await game.settings.set(Manager.id, `${this.id}.autoRecovery`, !!el.autoRecovery.checked);
		}
		if (el.autoSaves && !el.autoSaves.disabled) {
			await game.settings.set(Manager.id, `${this.id}.autoSaves`, !!el.autoSaves.checked);
		}
		this._setView("main");
	}

	/* -------------------------------------------- */
	/*  Actions + used state                        */
	/* -------------------------------------------- */

	static _slugOf(item) {
		return item.slug ?? item.system?.slug ?? game.pf2e?.system?.sluggify?.(item.name) ?? item.name;
	}

	/**
	 * Action/feat items of ONE action type: "action" (1/2/3 actions),
	 * "reaction" or "free". Strikes (weapons), spells and passives are never
	 * listed. Deduped by slug within the type.
	 */
	static _itemsOf(actor, actionType) {
		const seen = new Set();
		const out = [];
		for (const item of actor.items) {
			if (!["action", "feat"].includes(item.type)) continue;
			if (item.system?.actionType?.value !== actionType) continue;
			if (item.suppressed) continue; // the sheet hides suppressed items too
			const slug = this._slugOf(item);
			if (seen.has(slug)) continue;
			seen.add(slug);
			out.push(item);
		}
		return out.sort((a, b) => a.name.localeCompare(b.name));
	}

	/**
	 * The exact icon the pf2e character sheet's Actions tab shows for this item
	 * (verbatim port of the img IIFE in pf2e.mjs ~25622 + createAbilityViewData
	 * `usable` + getActionIcon). Placeholder art (action glyph, type default,
	 * red book) falls back to the self-effect image or the action-cost glyph,
	 * so the hub always matches the sheet.
	 */
	static _sheetImg(item) {
		const glyph = this._actionIcon(item.actionCost);
		const isPlaceholder = [
			glyph,
			`systems/pf2e/icons/default-icons/${item._source?.type ?? item.type}.svg`,
			"icons/sundries/books/book-red-exclamation.webp"
		].includes(item.img);
		if (item.type === "action" && !isPlaceholder) return item.img;
		const usable = !!item.system?.selfEffect || !!item.system?.frequency || !!item.crafting;
		// The sheet fills `selfEffect.img` itself during getData
		// (`selfEffect.img ??= fromUuidSync(selfEffect.uuid)?.img`, pf2e.mjs
		// ~17273) — the item data has no img until a sheet renders, so resolve
		// it the same way here (read-only, the item is not mutated).
		const selfEffect = item.system?.selfEffect;
		let selfEffectImg = selfEffect?.img ?? null;
		if (selfEffect && !selfEffectImg && selfEffect.uuid) {
			try {
				selfEffectImg = fromUuidSync(selfEffect.uuid)?.img ?? null;
			} catch {
				selfEffectImg = null;
			}
		}
		return selfEffectImg ?? (usable && !isPlaceholder ? item.img : glyph);
	}

	/** pf2e getActionIcon (pf2e.mjs ~13905). */
	static _actionIcon(cost) {
		const base = "systems/pf2e/icons/actions/";
		const map = {
			0: "FreeAction",
			free: "FreeAction",
			1: "OneAction",
			2: "TwoActions",
			3: "ThreeActions",
			"1 or 2": "OneTwoActions",
			"1 to 3": "OneThreeActions",
			"2 or 3": "TwoThreeActions",
			reaction: "Reaction",
			passive: "Passive"
		};
		if (cost === null || cost === undefined) return `${base}Passive.webp`;
		const key = typeof cost === "object" ? (cost.type === "action" ? cost.value : cost.type) : cost;
		const name = map[String(key ?? "").toLowerCase().trim()];
		return name ? `${base}${name}.webp` : `${base}Empty.webp`;
	}

	/* -------------------------------------------- */
	/*  Attacks (strikes)                           */
	/* -------------------------------------------- */

	/**
	 * Roll-option toggles of the sheet's Actions tab (e.g. Broadleaf Shield's
	 * dropdown, Sapling Shield's checkbox) — port of the sheet's
	 * `templates/actors/partials/toggles.hbs` fed with `toggles.actions`
	 * (`actor.synthetics.toggles` grouped by `placement`, default "actions").
	 * Any future toggle with that placement shows up here automatically.
	 */
	static _togglesOf(actor, placement = "actions") {
		// placement "actions" = the sheet's Actions tab, "spellcasting" = its
		// Spellcasting tab (e.g. Spellshape) — toggles.hbs in both places.
		const canWrite = this._canWrite(actor);
		const domains = actor.synthetics?.toggles ?? {};
		return Object.values(domains)
			.flatMap((domain) => Object.values(domain ?? {}))
			.filter((toggle) => toggle && (toggle.placement ?? "actions") === placement)
			.map((toggle) => {
				const suboptions = (toggle.suboptions ?? []).map((sub) => ({
					value: sub.value,
					label: game.i18n.localize(sub.label ?? String(sub.value)),
					selected: !!sub.selected
				}));
				return {
					itemId: toggle.itemId ?? "",
					domain: toggle.domain,
					option: toggle.option,
					label: game.i18n.localize(toggle.label ?? toggle.option),
					checked: !!toggle.checked,
					alwaysActive: !!toggle.alwaysActive,
					// Sheet: disabled when alwaysActive or not enabled.
					disabled: !canWrite || !!toggle.alwaysActive || !toggle.enabled,
					dim: !(toggle.checked || toggle.enabled),
					suboptions,
					// Sheet: a single suboption renders a disabled select.
					selectDisabled: !canWrite || suboptions.length === 1
				};
			});
	}

	/**
	 * Strike rows built from `actor.system.actions` — the same strike objects
	 * the character sheet's strike.hbs renders, so every button calls the
	 * same system function the sheet does. `index` is the position in
	 * `actor.system.actions` (how handlers re-resolve the live strike).
	 * Skipped: the basic fist (`basic-unarmed`, user rule — other unarmed
	 * strikes stay) and strikes the sheet hides (`visible === false`).
	 * Reload weapons get the sheet's magazine block (`_reloadOf`) with an
	 * inline ammo dropdown instead of pf2e's (unexported) WeaponReloader popup.
	 */
	static _attacksOf(actor) {
		const strikes = Array.isArray(actor.system?.actions) ? actor.system.actions : [];
		const canWrite = this._canWrite(actor);
		const out = [];
		strikes.forEach((strike, index) => {
			// Grenades / area-fire / auto-fire entries are rendered by the sheet too.
			if (!["strike", "area-fire", "auto-fire"].includes(strike?.type) || !strike.item) return;
			if (strike.visible === false) return;
			if (strike.item.slug === "basic-unarmed") return;
			const ready = !!strike.ready;
			const ammo = strike.ammunition;
			out.push({
				index,
				itemId: strike.item.id,
				name: strike.label ?? strike.item.name,
				img: strike.item.img,
				ready,
				handsAvailable: !!strike.handsAvailable,
				handsOccupied: !ready && !strike.handsAvailable,
				main: ready && strike.canAttack !== false ? this._attackDamage(strike, null) : null,
				altUsages: ready
					? (strike.altUsages ?? []).map((usage, i) => ({
							...this._attackDamage(usage, i),
							// Same icon/label choice as strike.hbs's alt-usage block.
							icon: usage.item?.isThrown
								? "systems/pf2e/icons/mdi/thrown.svg"
								: usage.type === "auto-fire"
									? "systems/pf2e/assets/icons/striking-balls.svg"
									: usage.item?.isRanged
										? null
										: "systems/pf2e/icons/mdi/sword.svg",
							iconLabel: game.i18n.localize(
								usage.item?.isThrown
									? "PF2E.Item.Weapon.ThrownUsage.Label"
									: usage.type === "auto-fire"
										? "PF2E.Actions.AutoFire.Title"
										: "PF2E.Item.Weapon.MeleeUsage.Label"
							)
						}))
					: [],
				ammo:
					ready && ammo && !ammo.requiresReload
						? {
								options: (ammo.compatible ?? []).map((o) => ({
									id: o.id,
									label: o.label,
									selected: o.id === ammo.selected?.id
								}))
							}
						: null,
				reload: ready && ammo?.requiresReload ? this._reloadOf(actor, strike, ammo, canWrite) : null,
				aux: strike.handsAvailable
					? (strike.auxiliaryActions ?? []).map((aux, i) => ({
							index: i,
							label: aux.label,
							glyph: aux.glyph,
							glyphIcon: this._glyphIcon(aux.glyph),
							options: aux.options ?? null
						}))
					: []
			});
		});
		return out;
	}

	/**
	 * pf2e action icon image for a glyph code (strike "A", getActionGlyph's
	 * "1"/"2"/"3"/"R"/"F"/"1/2"/"1 – 3"/"2/3"). Images instead of the
	 * Pathfinder2eActions font, which didn't take inside our buttons.
	 * Unknown codes → null (template falls back to the text glyph).
	 */
	static _glyphIcon(glyph) {
		const map = {
			A: "OneAction",
			1: "OneAction",
			2: "TwoActions",
			3: "ThreeActions",
			R: "Reaction",
			F: "FreeAction",
			"1/2": "OneTwoActions",
			"1 – 3": "OneThreeActions",
			"1 - 3": "OneThreeActions",
			"2/3": "TwoThreeActions"
		};
		const name = map[String(glyph ?? "").trim()];
		return name ? `systems/pf2e/icons/actions/${name}.webp` : null;
	}

	/** The sheet's "attackDamage" inline partial data for a strike or alt usage. */
	static _attackDamage(strike, altIndex) {
		return {
			altIndex,
			isStrike: strike.type === "strike",
			glyph: strike.glyph ?? "A",
			glyphIcon: this._glyphIcon(strike.glyph ?? "A"),
			disabled: strike.quantity === 0,
			variants: (strike.variants ?? []).map((v, i) => ({ index: i, label: v.label, first: i === 0 })),
			dealsDamage: !!strike.item?.dealsDamage,
			doubleBarrel: strike.doubleBarrel ? { selected: !!strike.doubleBarrel.selected } : null,
			versatile: (strike.versatileOptions ?? []).map((o) => ({
				value: o.value,
				selected: !!o.selected,
				label: game.i18n.localize(o.label ?? ""),
				glyph: o.glyph
			}))
		};
	}

	/**
	 * Live strike (or alt usage) for a rendered row — re-resolved per click.
	 * The system RE-SORTS `actor.system.actions` on every data prep (ready
	 * first, held, then name), so a draw/sheathe can shift indices before the
	 * window re-renders: the rendered `itemId` must match, else we look the
	 * strike up by item id (never fire a different weapon). `requireReady`
	 * mirrors the sheet's `getAttackActionFromDOM(el, true)` for attack rolls.
	 */
	static _resolveStrike(actor, index, altIndex = null, { itemId = null, requireReady = false } = {}) {
		const actions = Array.isArray(actor?.system?.actions) ? actor.system.actions : [];
		let strike = actions.at(Number(index)) ?? null;
		if (itemId && strike?.item?.id !== itemId) strike = actions.find((s) => s?.item?.id === itemId) ?? null;
		if (!strike) return null;
		const target =
			altIndex === null || altIndex === undefined || altIndex === "" ? strike : (strike.altUsages?.at(Number(altIndex)) ?? null);
		if (requireReady && !target?.ready) return null;
		return target;
	}

	/** The real, editable item behind a strike (shield bash / rule-granted strikes are rebuilt per prep). */
	static _strikeSheetItem(actor, strike) {
		const item = strike?.item;
		if (!item) return null;
		const real = item.realItem ?? item.shield ?? item.rule?.item ?? item;
		return actor.items.has(real.id) ? real : null;
	}

	/** Mirror of the sheet's toggle-weapon-trait handler. */
	static async _toggleWeaponTrait(strike, button) {
		const item = strike?.item;
		const trait = button.dataset.trait;
		if (!item) return;
		if (trait === "double-barrel") {
			if (!item.traits?.has("double-barrel")) return;
			return item.system.traits.toggles.update({
				trait,
				selected: !item.system.traits.toggles.doubleBarrel.selected
			});
		}
		if (trait === "versatile") {
			const base = item.system.damage?.damageType ?? null;
			const selected = button.classList.contains("selected") || button.value === base ? null : button.value;
			if (selected === null || selected in CONFIG.PF2E.damageTypes) {
				return item.system.traits.toggles.update({ trait, selected });
			}
		}
	}

	/* -------------------------------------------- */
	/*  Reload weapons (port of the sheet's ammo     */
	/*  block + pf2e's WeaponReloader)               */
	/* -------------------------------------------- */

	/**
	 * Data for the sheet's reload-weapon ammo block (strike.hbs
	 * `action.ammunition.requiresReload`): loaded rounds, the "Reload ◆ /
	 * N Empty" line and — when open — the inline ammo dropdown, whose list
	 * is WeaponReloader#_prepareContext's (unstowed ammo + weapons usable as
	 * ammo that fit this weapon, depleted ones last).
	 */
	static _reloadOf(actor, strike, ammo, canWrite) {
		const weapon = actor.items.get(strike.item.id) ?? strike.item;
		const capacity = Number(ammo.capacity) || 0;
		const remaining = Number(ammo.remaining) || 0;
		const key = `${actor.id}:${weapon.id}`;
		if (remaining <= 0 || !canWrite) this._reloadOpen.delete(key);
		const open = this._reloadOpen.has(key);
		return {
			canWrite,
			open,
			loaded: (ammo.loaded ?? []).map((round) => ({
				id: round.id,
				name: round.name,
				img: round.img,
				quantity: round.quantity,
				max: round.max,
				isTemporary: !!round.isTemporary,
				selected: round.id === ammo.selected?.id,
				descKey: `r:${actor.id}:${weapon.id}:${round.id}`,
				expanded: this._reloadDescOpen.has(`r:${actor.id}:${weapon.id}:${round.id}`)
			})),
			remaining,
			glyph: ammo.reloadGlyph || null,
			glyphIcon: this._glyphIcon(ammo.reloadGlyph),
			emptyLabel:
				capacity > 1
					? game.i18n.format("PF2E.Actor.Character.EmptyMultipleLabel", { value: remaining })
					: game.i18n.localize("PF2E.Actor.Character.EmptyLabel"),
			showAll: capacity > 1,
			choices: open ? this._reloadChoices(actor, weapon) : []
		};
	}

	/** WeaponReloader#_prepareContext's compatible list. */
	static _reloadChoices(actor, weapon) {
		const candidates = [
			...(actor.itemTypes?.ammo ?? []).filter((item) => !item.isStowed),
			...(actor.itemTypes?.weapon ?? []).filter((item) => item.system?.usage?.canBeAmmo)
		].filter((item) => item.isAmmoFor?.(weapon));
		const choices = candidates.map((item) => {
			const isAmmo = item.isOfType("ammo");
			const uses = isAmmo && item.system.uses?.max > 1 ? item.system.uses : null;
			return {
				id: item.id,
				name: item.name,
				img: item.img,
				quantity: item.quantity,
				uses: uses ? uses.value : null,
				isTemporary: !!item.isTemporary,
				depleted: item.quantity === 0 || (isAmmo && item.system.uses?.value === 0),
				descKey: `a:${actor.id}:${item.id}`,
				expanded: this._reloadDescOpen.has(`a:${actor.id}:${item.id}`)
			};
		});
		// Stable: depleted last, otherwise inventory order (like the reloader).
		return [...choices.filter((c) => !c.depleted), ...choices.filter((c) => c.depleted)];
	}

	/** pf2e's getLoadedAmmo (not exported). */
	static _loadedAmmo(weapon) {
		if (!weapon?.system?.ammo?.capacity || !weapon.subitems) return [];
		return weapon.subitems
			.filter((item) => item.isOfType("ammo") || (item.isOfType("weapon") && item.isAmmoFor(weapon)))
			.sort((a, b) => (a.sort ?? 0) - (b.sort ?? 0));
	}

	/** The real weapon item behind a strike row (subitem writes need the actor's own item). */
	static _reloadWeaponOf(actor, strike) {
		const id = strike?.item?.id;
		return id ? (actor.items.get(id) ?? null) : null;
	}

	/** Open/close a weapon's inline ammo dropdown. */
	static _toggleReload(actor, weaponId) {
		const key = `${actor.id}:${weaponId}`;
		if (this._reloadOpen.has(key)) this._reloadOpen.delete(key);
		else this._reloadOpen.add(key);
		this._render();
	}

	/** Expand/collapse an ammo row's description (the sheet/reloader's expandable item summary). */
	static _toggleReloadDesc(key) {
		if (this._reloadDescOpen.has(key)) this._reloadDescOpen.delete(key);
		else this._reloadDescOpen.add(key);
		this._reloadDescCache.delete(key); // re-read on every open
		this._render();
	}

	/**
	 * Fill an expanded ammo row's description box: traits + description from
	 * `item.getChatData()` — what pf2e's Item_summary (the reloader's
	 * expandable summary) shows. Cached per row so live re-renders don't flicker.
	 */
	static async _fillReloadDesc(box, key, item) {
		if (!box) return;
		const cached = this._reloadDescCache.get(key);
		if (cached !== undefined) {
			box.innerHTML = cached;
			return;
		}
		if (!item) return;
		const escape = foundry.utils.escapeHTML ?? ((s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`));
		const data = (await item.getChatData?.()) ?? {};
		const tags = [];
		const rarity = data.rarity?.slug ?? item.system?.traits?.rarity;
		if (rarity && rarity !== "common") tags.push(game.i18n.localize(CONFIG.PF2E.rarityTraits?.[rarity] ?? rarity));
		for (const trait of data.traits ?? []) {
			const label = typeof trait === "string" ? trait : (trait?.label ?? trait?.name);
			if (label) tags.push(game.i18n.localize(label));
		}
		const tagHtml = tags.length
			? `<div class="ph-reload-tags">${tags.map((t) => `<span class="ph-reload-tag">${escape(t)}</span>`).join("")}</div>`
			: "";
		const description = data.description?.value ?? "";
		const html = tagHtml + (description || `<p class="ph-none">—</p>`);
		this._reloadDescCache.set(key, html);
		if (box.isConnected) box.innerHTML = html;
	}

	/**
	 * Port of WeaponReloader#reloadWeapon: load 1 round (or as many as fit
	 * with `all`), post the Reload card in combat, close the dropdown once
	 * the magazine is full.
	 */
	static async _reloadWeapon(actor, weapon, ammoId, all = false, glyph = null) {
		if (!this._canWrite(actor) || !weapon) return;
		const ammo = actor.inventory?.get(ammoId) ?? actor.items.get(ammoId);
		if (!ammo) return;
		const capacity = weapon.system.ammo?.capacity ?? 0;
		const loaded = this._loadedAmmo(weapon).filter(
			(item) => !(item.isOfType("ammo") && item.isMagazine && item.system.uses.value === 0)
		);
		const count = loaded.reduce((sum, item) => sum + (Number(item.quantity) || 0), 0);
		const room = Math.max(0, capacity - count);
		const quantity = all ? Math.min(room, ammo.quantity) : 1;
		if (room > 0) {
			await weapon.attach(ammo, { quantity, stack: true });
			await this._postReloadMessage(actor, weapon, ammo, glyph);
		}
		if (capacity && count + quantity >= capacity) {
			this._reloadOpen.delete(`${actor.id}:${weapon.id}`);
			this._render();
		}
	}

	/** WeaponReloader's in-combat Reload chat card (same templates and strings). */
	static async _postReloadMessage(actor, weapon, ammo, glyph) {
		if (!game.combat || !actor) return;
		const render = foundry.applications.handlebars.renderTemplate;
		const flavor = await render("./systems/pf2e/templates/chat/action/flavor.hbs", {
			action: {
				title: "PF2E.Actions.Interact.Title",
				subtitle: "PF2E.Actions.Interact.Reload.Title",
				glyph: glyph || null
			},
			traits: [
				{
					name: "manipulate",
					label: game.i18n.localize(CONFIG.PF2E.actionTraits?.manipulate ?? "manipulate"),
					description: CONFIG.PF2E.traitsDescriptions?.manipulate ?? null
				}
			]
		});
		const content = await render("./systems/pf2e/templates/chat/action/content.hbs", {
			imgPath: weapon.img,
			message: game.i18n.format("PF2E.Actions.Interact.Reload.Description", {
				actor: actor.name,
				weapon: weapon.name,
				ammo: ammo.name
			})
		});
		const token = actor.getActiveTokens(false, true).shift();
		await getDocumentClass("ChatMessage").create({
			content,
			speaker: ChatMessage.getSpeaker({ actor, token }),
			flavor,
			style: CONST.CHAT_MESSAGE_STYLES.EMOTE
		});
	}

	/** The sheet's `unload` action (Shift skips the confirm). */
	static async _unloadRound(actor, weapon, roundId, event) {
		if (!this._canWrite(actor)) return;
		const round = weapon?.subitems?.get(roundId);
		await round?.detach({ skipConfirm: !!event?.shiftKey });
	}

	/** The sheet's `change-ammo-quantity` listener (plus "+N"/"-N" deltas like its data-allow-delta). */
	static async _setRoundQuantity(actor, weapon, roundId, raw) {
		const round = weapon?.subitems?.get(roundId);
		if (!this._canWrite(actor) || !round?.isOfType("ammo", "weapon")) return this._render();
		const isMagazine = round.isOfType("ammo") && round.isMagazine;
		const current = isMagazine ? round.system.uses.value : round.quantity;
		const text = String(raw ?? "").trim();
		let value = Number(text);
		if (!Number.isFinite(value)) return this._render();
		if (/^[+-]/.test(text)) value = current + value;
		value = Math.max(0, Math.round(value));
		if (value === 0 && !(isMagazine && !round.system.uses.autoDestroy)) return round.delete();
		if (isMagazine) return round.update({ "system.uses.value": value });
		return round.update({ "system.quantity": value });
	}

	/** The sheet's `select-ammo` action: picked round first, empty rounds dropped. */
	static async _selectRound(actor, weapon, roundId) {
		if (!this._canWrite(actor) || !weapon?.subitems) return;
		const rounds = weapon.subitems.filter((item) => item.isOfType("ammo", "weapon") && item.isAmmoFor(weapon));
		const emptyIds = rounds.filter((item) => !item.quantity).map((item) => item.id);
		const rank = (source) => (rounds.some((item) => item.id === source._id) ? (source._id === roundId ? 1 : 2) : 0);
		const sources = foundry.utils
			.deepClone(weapon._source.system.subitems ?? [])
			.sort((a, b) => (a.sort ?? 0) - (b.sort ?? 0))
			.filter((source) => !emptyIds.includes(source._id ?? ""))
			.map((source, order) => ({ source, order }))
			.sort((a, b) => rank(a.source) - rank(b.source) || a.order - b.order)
			.map(({ source }) => source);
		for (const [i, source] of sources.entries()) source.sort = i;
		await weapon.update({ "system.subitems": sources });
	}

	/** `{value, max, label}` for items with a system frequency (sheet's "1 / 1 per day"), else null. */
	static _frequencyOf(item) {
		const freq = item.system?.frequency;
		if (!freq || !Number.isFinite(Number(freq.max)) || Number(freq.max) <= 0) return null;
		const max = Number(freq.max);
		const value = Math.max(0, Math.min(max, Number(freq.value ?? max) || 0));
		const perKey = CONFIG.PF2E?.frequencies?.[freq.per];
		const per = perKey ? game.i18n.localize(perKey) : (freq.per ?? "");
		return { value, max, label: `/ ${max} ${game.i18n.localize("PF2E.Frequency.per")} ${per}`.trim() };
	}

	static async _setFrequency(actor, itemId, raw) {
		const item = actor?.items.get(itemId);
		const freq = item ? this._frequencyOf(item) : null;
		if (!freq || !this._canWrite(actor)) return this._render();
		const n = Math.round(Number(raw));
		if (!Number.isFinite(n)) return this._render();
		await item.update({ "system.frequency.value": Math.max(0, Math.min(freq.max, n)) });
	}

	static _usedMap(actor) {
		const used = actor?.getFlag?.(Manager.id, FLAG_KEY)?.used;
		return used && typeof used === "object" ? used : {};
	}

	static _canWrite(actor) {
		return !!actor && (game.user.isGM || actor.isOwner);
	}

	static async _setUsed(actor, slug, used) {
		if (!this._canWrite(actor) || !slug) return;
		await actor.update({ [`flags.${Manager.id}.${FLAG_KEY}.used.${slug}`]: !!used });
	}

	static async _clearUsed(actor) {
		if (!actor || !game.user.isActiveGM) return;
		const used = this._usedMap(actor);
		const slugs = Object.keys(used).filter((slug) => used[slug]);
		if (!slugs.length) return;
		// Absolute false writes (no deletion syntax) — merge-safe and idempotent.
		const update = {};
		for (const slug of slugs) update[`flags.${Manager.id}.${FLAG_KEY}.used.${slug}`] = false;
		await actor.update(update);
	}

	static _clearCombat(combat) {
		if (!game.user.isActiveGM) return;
		for (const combatant of combat?.combatants ?? []) this._clearCombatant(combatant);
	}

	/**
	 * The hub reads the WORLD actor; an unlinked combatant's `actor` is the
	 * synthetic token actor, so clear both (each call is a no-op when clean).
	 */
	static _clearCombatant(combatant) {
		const actors = new Set([combatant?.actor, game.actors.get(combatant?.actorId ?? "")].filter(Boolean));
		for (const actor of actors) {
			this._clearUsed(actor).catch((error) => console.warn(`${Manager.id} | party-hub reset failed`, error));
		}
	}

	/** Native "Use" (createUseActionMessage via the hotbar entry point) + mark used. */
	static async _useAction(actor, itemId, event) {
		const item = actor?.items.get(itemId);
		if (!item) return;
		let result = null;
		try {
			result = await game.pf2e.rollItemMacro(item.uuid, event ?? null);
		} catch (error) {
			console.warn(`${Manager.id} | party-hub use failed`, error);
			return;
		}
		// null = nothing was posted (e.g. a cancelled crafting pick) → don't cross it out.
		if (!result) return;
		// Frequency actions: the system's Use already decremented the count.
		if (this._frequencyOf(item)) return;
		await this._setUsed(actor, this._slugOf(item), true);
	}

	/* -------------------------------------------- */
	/*  Custom Actions (end of the Actions tab)     */
	/* -------------------------------------------- */

	/** Picked weapon per `<actorId>:<custom id>` (session only). */
	static _customWeapons = {};

	static _featBySlug(actor, slug) {
		return actor?.items.find((item) => item.type === "feat" && this._slugOf(item) === slug) ?? null;
	}

	/** Ready melee strikes (no basic fist) — the weapons a "meleeStrike" custom action can use. */
	static _meleeStrikes(actor) {
		const strikes = Array.isArray(actor?.system?.actions) ? actor.system.actions : [];
		return strikes.filter(
			(s) => s?.type === "strike" && s.item && s.ready && s.visible !== false && s.item.slug !== "basic-unarmed" && s.item.isMelee
		);
	}

	/** The strike a custom action uses: the picked weapon if still ready, else the first one. */
	static _customStrike(actor, def) {
		const strikes = this._meleeStrikes(actor);
		const picked = this._customWeapons[`${actor.id}:${def.id}`];
		return strikes.find((s) => s.item.id === picked) ?? strikes[0] ?? null;
	}

	/** Rows of the Custom Actions section (only actions whose feat the actor has). */
	static _customActionsOf(actor) {
		const used = this._usedMap(actor);
		return CUSTOM_ACTIONS.filter((def) => this._featBySlug(actor, def.feat)).map((def) => {
			const strikes = def.kind === "meleeStrike" ? this._meleeStrikes(actor) : [];
			const strike = this._customStrike(actor, def);
			const markSlugs = def.markUsed ?? [def.id];
			const variants =
				strike && strike.canAttack !== false
					? (strike.variants ?? [])
							.map((v, i) => ({ index: i, label: v.label }))
							.filter((v) => !(def.skipFirstVariant && v.index === 0))
					: [];
			variants.forEach((v, i) => (v.first = i === 0));
			return {
				id: def.id,
				name: Manager.localize(def.nameKey),
				img: strike?.item?.img ?? this._actionIcon(def.cost),
				glyphIcon: this._actionIcon(def.cost),
				canMark: markSlugs.length > 0,
				used: markSlugs.some((slug) => !!used[slug]),
				weapons: strikes.map((s) => ({ id: s.item.id, label: s.label ?? s.item.name, selected: s === strike })),
				variants,
				firstVariant: variants[0]?.index ?? null,
				canWrite: this._canWrite(actor)
			};
		});
	}

	static _setCustomUsed(actor, def, value) {
		const slugs = def.markUsed ?? [def.id];
		if (!this._canWrite(actor) || !slugs.length) return;
		const update = {};
		for (const slug of slugs) update[`flags.${Manager.id}.${FLAG_KEY}.used.${slug}`] = !!value;
		return actor.update(update);
	}

	/**
	 * Run a custom action. "meleeStrike": exactly one other creature targeted →
	 * Action Tracker gets ONE entry (name, cost) and the attack roll is hidden
	 * there → the feat's Use card is posted (hidden from the tracker too) →
	 * marked used → one native Strike with the picked weapon at the picked MAP
	 * variant, roll dialogs hidden (module macro rule).
	 */
	static async _useCustomAction(actor, defId, variantIndex) {
		const def = CUSTOM_ACTIONS.find((d) => d.id === defId);
		if (!def || !this._canWrite(actor)) return;
		const targets = [...game.user.targets];
		if (targets.length !== 1 || targets[0].actor === actor || targets[0].actor?.id === actor.id) {
			return ui.notifications.warn(Manager.localize("partyHub.custom.needTarget"));
		}
		if (def.targetConditions?.length && !def.targetConditions.some((slug) => targets[0].actor?.hasCondition?.(slug))) {
			const names = def.targetConditions.map((slug) => game.i18n.localize(CONFIG.PF2E.conditionTypes?.[slug] ?? slug));
			const list = names.length > 1 ? `${names.slice(0, -1).join(", ")} or ${names.at(-1)}` : names[0];
			return ui.notifications.warn(Manager.localize("partyHub.custom.needCondition", { conditions: list }));
		}
		if (def.skipFirstVariant && Number(variantIndex) === 0) return;
		let strike = this._customStrike(actor, def);
		if (!strike?.variants?.[Number(variantIndex)]) return ui.notifications.warn(Manager.localize("partyHub.custom.noWeapon"));

		// The feat's toggle ON before the roll (the toggle re-prepares the actor,
		// which rebuilds actor.system.actions → re-resolve the strike afterwards).
		if (def.rollOption) {
			const { domain, option } = def.rollOption;
			if (!actor.rollOptions?.[domain]?.[option]) {
				const feat = this._featBySlug(actor, def.feat);
				try {
					await actor.toggleRollOption(domain, option, feat?.id ?? null, true);
				} catch (error) {
					console.warn(`${Manager.id} | party-hub custom action toggle failed`, error);
				}
				strike = this._customStrike(actor, def);
			}
		}
		const variant = strike?.variants?.[Number(variantIndex)];
		if (!variant) return ui.notifications.warn(Manager.localize("partyHub.custom.noWeapon"));

		const name = Manager.localize(def.nameKey);
		try {
			await ActionTrackerTool.logAndSuppress(actor, {
				name,
				cost: def.cost,
				icon: strike.item?.img ? { img: strike.item.img } : { fa: "fa-sword" },
				suppress: { hide: { count: 1, types: ["attack-roll"] } }
			});
		} catch (error) {
			console.warn(`${Manager.id} | party-hub custom action tracker failed`, error);
		}

		// The feat's Use card (= createUseActionMessage for a feat without
		// self-effect / frequency / crafting: item.toMessage), flagged so the
		// Action Tracker doesn't count the feat on top of our entry.
		const feat = this._featBySlug(actor, def.useFeat);
		if (feat) {
			try {
				const message = await feat.toMessage(null, { create: false });
				if (message) {
					const data = message.toObject();
					foundry.utils.setProperty(data, `flags.${Manager.id}.actionTracker`, { hide: true });
					await ChatMessage.implementation.create(data);
				}
			} catch (error) {
				console.warn(`${Manager.id} | party-hub custom action card failed`, error);
			}
		}
		await this._setCustomUsed(actor, def, true);

		const flags = game.user.flags.pf2e?.settings;
		const prev = flags ? { check: flags.showCheckDialogs, damage: flags.showDamageDialogs } : null;
		if (flags) {
			flags.showCheckDialogs = false;
			flags.showDamageDialogs = false;
		}
		let roll = null;
		try {
			roll = await variant.roll({});
		} catch (error) {
			console.warn(`${Manager.id} | party-hub custom action strike failed`, error);
		} finally {
			if (flags) {
				flags.showCheckDialogs = prev.check;
				flags.showDamageDialogs = prev.damage;
			}
		}
		// Hit = success (2) or critical success (3). Flat checks are ignored on
		// purpose (user rule): if one fails, the table simply doesn't Trip.
		if (def.freeOnHit && Number(roll?.degreeOfSuccess) >= 2) {
			try {
				await ActionTrackerTool.grantFreeFollowUp(actor, { action: def.freeOnHit });
			} catch (error) {
				console.warn(`${Manager.id} | party-hub custom action free follow-up failed`, error);
			}
		}
	}

	/* -------------------------------------------- */
	/*  Context                                     */
	/* -------------------------------------------- */

	static async _column(side) {
		const actor = this._assignedActor(side);
		if (!actor) return { side, empty: true };
		// Column panel (Rest / Coins) replaces this column's body only.
		const panel = this._panelContext(side, actor);
		if (panel) {
			return { side, empty: false, actorId: actor.id, name: actor.name, img: actor.img, canWrite: this._canWrite(actor), panel };
		}
		const hp = actor.system?.attributes?.hp ?? {};
		const value = Math.max(0, Number(hp.value) || 0);
		const max = Math.max(0, Number(hp.max) || 0);
		const temp = Math.max(0, Number(hp.temp) || 0);
		const pct = max > 0 ? Math.min(100, Math.round((value / max) * 100)) : 0;
		const tempPct = max > 0 ? Math.min(100, Math.round((temp / max) * 100)) : 0;
		const thresholds = this._hpThresholds();
		const used = this._usedMap(actor);
		const row = (item, icon) => {
			const slug = this._slugOf(item);
			const frequency = this._frequencyOf(item);
			return {
				id: item.id,
				name: item.name,
				img: icon ?? this._sheetImg(item),
				frequency,
				// Frequency actions (e.g. 1/day): "used" is the system's own
				// remaining count — no flag, so the turn-start reset never
				// touches them; the system's rest refreshes them.
				used: frequency ? frequency.value <= 0 : !!used[slug]
			};
		};
		// Per-column tab (Actions | Inventory | Spells); only the active tab's data is built.
		const available = this._availableTabs(actor);
		const tab = this._tabOf(side, available);
		// Clicking the active tab again closes the tab area: no tab content is built.
		const collapsed = !!this._collapsed[side] && this._isSingle();
		const shown = collapsed ? null : tab;
		const isInventory = shown === "inventory";
		const isSpells = shown === "spells";
		const isSkills = shown === "skills";
		const isFeats = shown === "feats";
		const isActions = shown === "actions";
		const spellTabs = isSpells ? this._spellSubTabs(actor, side) : { show: false, buttons: [], active: null };
		const mobility = this._mobilityOf(actor);
		// "Hide empty sections" setting: Actions tab drops sections with nothing
		// in them (Attacks counts its roll-option toggles as content).
		const hideEmpty = isActions && this._flagSetting("hideEmptySections");
		const sections = !isActions
			? []
			: SECTIONS.map(({ type, titleKey, emptyKey, icon }) => ({
					type,
					title: Manager.localize(`partyHub.${titleKey}`),
					emptyText: Manager.localize(`partyHub.${emptyKey}`),
					items: this._itemsOf(actor, type).map((item) => row(item, icon))
				})).filter((section) => !hideEmpty || section.items.length);
		const toggles = isActions ? this._togglesOf(actor, "actions") : isSpells ? this._togglesOf(actor, "spellcasting") : [];
		const attacks = isActions ? this._attacksOf(actor) : [];
		const showAttacks = !hideEmpty || attacks.length > 0 || toggles.length > 0;
		// Custom Actions section: only drawn when the character has any (no "none" line).
		const customActions = isActions ? this._customActionsOf(actor) : [];
		// "Lock toggles in place": section title + toggles in a fixed head (only when there are toggles).
		const lockToggles = (isActions || isSpells) && toggles.length > 0 && this._flagSetting("lockToggles");
		return {
			tabs: available.map((t) => ({ id: t.id, label: Manager.localize(`partyHub.${t.labelKey}`), icon: t.icon, active: t.id === shown })),
			collapsed,
			lockToggles,
			// Spells head = sub-tab buttons and/or locked toggles (nothing → no head, no gap).
			spellHead: isSpells && (spellTabs.show || lockToggles),
			// Fixed head + scrolling list (.ph-split) instead of one scroll area.
			splitSections: isInventory || isSpells || (isActions && lockToggles),
			isInventory,
			isSpells,
			isSkills,
			proficiencies: isSkills ? this._proficienciesOf(actor) : null,
			isFeats,
			feats: isFeats ? this._featsOf(actor) : null,
			inventory: isInventory ? this._inventoryOf(actor) : null,
			spellTabs,
			// Activations = our own Scrolls / Wands sections only; pf2e's runtime
			// one-entry-per-item sections (`<itemId>-casting`) are NOT rendered (user rule).
			spells: isSpells && spellTabs.active !== "activations" ? await this._spellsOf(actor, spellTabs.active) : [],
			activations: isSpells && spellTabs.active === "activations" ? this._activationsOf(actor) : [],
			side,
			empty: false,
			actorId: actor.id,
			name: actor.name,
			img: actor.img,
			hp: { value, max, temp, pct, tempPct },
			level: this._levelOf(actor),
			heroPoints: this._heroPointsOf(actor),
			recovery: this._recoveryOf(actor),
			hpState: pct <= thresholds.low ? "low" : pct <= thresholds.mid ? "mid" : "high",
			defense: this._defenseOf(actor),
			awareness: this._awarenessOf(actor),
			saves: this._savesOf(actor),
			mobility,
			// Setting on + no immunity/weakness/resistance at all → no IWR box.
			// "Minimized IWRs" also drops the box (its lines move into the defense box).
			iwrHidden:
				this._flagSetting("minimizedIwr") || (this._hideEmptyIwr() && !mobility.iwr.some((group) => group.tags.length)),
			minimizedIwr: this._flagSetting("minimizedIwr"),
			// Minimized IWRs: only the kinds that have entries, one line each.
			iwrLines:this._flagSetting("minimizedIwr") ? mobility.iwr.filter((group) => group.tags.length) : [],
			toggles,
			// Native trade needs an owned character/NPC on this side.
			canTrade: isInventory && this._canWrite(actor) && actor.isOfType("character", "npc"),
			// One global "Create Item" button instead of the sheet's per-section "+".
			canCreateItem: isInventory && this._canWrite(actor),
			attacks,
			showAttacks,
			// Everything hidden → one "nothing here" line instead of a blank tab.
			actionsEmpty: hideEmpty && !showAttacks && sections.length === 0 && customActions.length === 0,
			sections,
			customActions,
			canWrite: this._canWrite(actor)
		};
	}

	/* -------------------------------------------- */
	/*  Tabs (per column, session only)             */
	/* -------------------------------------------- */

	/* -------------------------------------------- */
	/*  Skills tab (the sheet's Proficiencies tab)  */
	/* -------------------------------------------- */

	/**
	 * Port of the character sheet's Proficiencies tab
	 * (templates/actors/character/tabs/proficiencies.hbs + CharacterSheetPF2e
	 * getData): Core Skills, Lore Skills, Attacks, Defenses, Spells (when
	 * spellcasting rank > 0) and Class DCs, with the same filters/labels/sort.
	 */
	static _proficienciesOf(actor) {
		const canWrite = this._canWrite(actor);
		const rankLabel = (rank) => game.i18n.localize(`PF2E.ProficiencyLevel${Math.clamp(Number(rank) || 0, 0, 4)}`);
		const rankOptions = (rank) =>
			[0, 1, 2, 3, 4].map((n) => ({ value: n, label: rankLabel(n), selected: n === (Number(rank) || 0) }));
		const bactrian = (key) => key.split("-").map((part) => part.capitalize()).join("");

		const skillRows = Object.entries(actor.system?.skills ?? {}).map(([key, skill]) => {
			const statistic = actor.skills?.[key] ?? actor.getStatistic?.(skill.slug ?? key);
			const label = game.i18n.localize(skill.label ?? statistic?.label ?? key);
			const rank = Number(skill.rank) || 0;
			return {
				key,
				slug: skill.slug ?? key,
				label,
				lore: !!skill.lore,
				itemId: skill.itemId ?? null,
				mod: this._signed(statistic?.mod ?? skill.value ?? 0),
				modifiersHtml: this._modifiersHtml(statistic?.check?.modifiers ?? [], label),
				breakdown: skill.breakdown ?? "",
				rank,
				rankLabel: rankLabel(rank),
				rankOptions: rankOptions(rank)
			};
		});
		const coreSkills = skillRows.filter((s) => !s.lore);
		const loreSkills = skillRows.filter((s) => s.lore);

		// Sheet: drop invisible entries and untrained non-custom ones, label, sort by label.
		const martial = (kind) => {
			const source = actor.system?.proficiencies?.[kind] ?? {};
			return Object.entries(source)
				.filter(([, p]) => p && p.visible !== false && !((Number(p.rank) || 0) === 0 && !p.custom))
				.map(([key, p]) => {
					let label;
					if (kind === "attacks") {
						const group = /^weapon-group-([-\w]+)$/.exec(key);
						const base = /^weapon-base-([-\w]+)$/.exec(key);
						if (key in (CONFIG.PF2E.weaponCategories ?? {})) {
							label = ["unarmed", "simple", "martial", "advanced"].includes(key)
								? `PF2E.Actor.Character.Proficiency.Attack.${bactrian(key)}`
								: CONFIG.PF2E.weaponCategories[key];
						} else if (group) label = CONFIG.PF2E.weaponGroups?.[group[1]] ?? group[1];
						else if (base) label = CONFIG.PF2E.baseWeaponTypes?.[base[1]] ?? CONFIG.PF2E.baseShieldTypes?.[base[1]] ?? base[1];
						else label = p.label ?? key;
					} else {
						label = key in (CONFIG.PF2E.armorCategories ?? {})
							? `PF2E.Actor.Character.Proficiency.Defense.${bactrian(key)}`
							: p.label ?? key;
					}
					const rank = Number(p.rank) || 0;
					return {
						key,
						label: game.i18n.localize(label),
						custom: !!p.custom,
						mod: this._signed(Number(p.value) || 0),
						breakdown: p.breakdown ?? "",
						rank,
						rankLabel: rankLabel(rank),
						rankOptions: rankOptions(rank)
					};
				})
				.sort((a, b) => a.label.localeCompare(b.label, game.i18n.lang));
		};

		// Spellcasting proficiency (sheet: only when rank > 0).
		let spellcasting = null;
		const base = actor.spellcasting?.base;
		if ((Number(actor.system?.proficiencies?.spellcasting?.rank) || 0) > 0 && base) {
			const rank = Number(base.rank) || 0;
			spellcasting = {
				label: game.i18n.localize(base.label ?? "PF2E.Item.Spell.Plural"),
				mod: this._signed(base.mod ?? base.check?.mod ?? 0),
				breakdown: base.breakdown ?? base.check?.breakdown ?? "",
				rank,
				rankLabel: rankLabel(rank)
			};
		}

		// Class DCs (sheet: rank > 0 unless there are several; primary first).
		const allDCs = Object.values(actor.system?.proficiencies?.classDCs ?? {});
		const classDCs = allDCs
			.filter((dc) => (Number(dc.rank) || 0) > 0 || allDCs.length > 1)
			.sort((a, b) => (a.primary ? -1 : b.primary ? 1 : String(a.slug).localeCompare(String(b.slug))))
			.map((dc) => {
				const rank = Number(dc.rank) || 0;
				return {
					slug: dc.slug,
					label: game.i18n.localize(dc.label ?? dc.slug ?? ""),
					dc: dc.dc ?? dc.value ?? "",
					breakdown: dc.breakdown ?? "",
					secondary: !dc.primary && allDCs.length > 1,
					rank,
					rankLabel: rankLabel(rank)
				};
			});

		// Attribute modifiers (the Character tab's subsection.attributes), sheet order.
		const keyAttribute = actor.system?.details?.keyability?.value ?? null;
		const attributes = Object.entries(actor.system?.abilities ?? {}).map(([slug, attr]) => ({
			slug,
			label: game.i18n.localize(attr.label ?? CONFIG.PF2E.abilities?.[slug] ?? slug),
			shortLabel: game.i18n.localize(attr.shortLabel ?? slug.toUpperCase()),
			mod: this._signed(Number(attr.mod) || 0),
			key: slug === keyAttribute
		}));

		return {
			canWrite,
			attributes,
			coreSkills,
			loreSkills,
			attacks: martial("attacks"),
			defenses: martial("defenses"),
			spellcasting,
			classDCs
		};
	}

	/* -------------------------------------------- */
	/*  Feats tab (the sheet's Feats tab)           */
	/* -------------------------------------------- */

	/**
	 * Port of the character sheet's Feats tab (tabs/feats.hbs +
	 * partials/feat-slot.hbs): the same groups the sheet lists
	 * (`[...actor.feats, actor.feats.bonus]` — CharacterSheetPF2e#getData),
	 * each with its slots (`group.feats`: `{id, label, level, placeholder,
	 * feat, children}`; unslotted groups only hold filled entries) and the
	 * feats granted by a feat nested under it (`children`).
	 */
	static _featsOf(actor) {
		const canWrite = this._canWrite(actor);
		const feats = actor.feats;
		if (!feats) return { canWrite, groups: [] };
		const groups = [...feats, feats.bonus].filter(Boolean);
		const slotRow = (slot, nested = false) => {
			const feat = slot?.feat ?? null;
			return {
				slotId: slot?.id ?? "",
				label: slot?.label ?? "",
				level: slot?.level ?? "",
				placeholder: game.i18n.localize(slot?.placeholder ?? "PF2E.EmptySlot"),
				feat: feat ? { id: feat.id, name: feat.name, img: feat.img } : null,
				nested,
				canWrite,
				children: (slot?.children ?? []).map((child) => slotRow(child, true))
			};
		};
		return {
			canWrite,
			groups: groups.map((group) => ({
				id: group.id,
				label: game.i18n.localize(group.label ?? group.id),
				isBonus: group.id === "bonus",
				customLimit: group.customLimit
					? {
							label: game.i18n.localize(group.customLimit.label ?? ""),
							min: group.customLimit.min,
							max: group.customLimit.max,
							value: group.limit
						}
					: null,
				slots: (group.feats ?? []).map((slot) => slotRow(slot))
			}))
		};
	}

	/** The sheet's feat-limit input (`flags.pf2e.featLimits.<group>`), clamped to its range. */
	static async _setFeatLimit(actor, groupId, raw) {
		if (!this._canWrite(actor)) return;
		const group = groupId === "bonus" ? actor.feats?.bonus : actor.feats?.get(groupId);
		const range = group?.customLimit;
		if (!range) return;
		const value = Math.clamp(Math.trunc(Number(raw) || 0), range.min, range.max);
		await actor.update({ [`flags.pf2e.featLimits.${groupId}`]: value });
	}

	/**
	 * Drop a feat on the Feats tab. Feats from compendiums / the sidebar /
	 * another actor go through the sheet's own `_onDropItem` (→
	 * `actor.feats.insertFeat(item, {groupId, slotId})`, read from the drop
	 * target's `[data-group-id]` / `[data-slot-id]`); the character's own feats
	 * through the feat branch of the sheet's `_onSortItem` (insertFeat into that
	 * slot/section). Only feat items are accepted.
	 */
	static async _dropFeat(actor, event, data) {
		if (!this._canWrite(actor) || data?.type !== "Item") return;
		const sheet = actor.sheet;
		try {
			const item = data.uuid ? await fromUuid(data.uuid) : null;
			if (item && item.type !== "feat") {
				ui.notifications.warn(Manager.localize("partyHub.dropNotFeat"));
				return;
			}
			if (item?.parent && item.parent.uuid === actor.uuid) {
				// The feat branch of CharacterSheetPF2e#_onSortItem, without its
				// generic sibling-sort fallback (that one needs the sheet's DOM).
				const groupId = event.target?.closest?.("[data-group-id]")?.dataset.groupId;
				if (!groupId) return;
				const slotId = event.target.closest("[data-slot-id]")?.dataset.slotId || null;
				const group = actor.feats?.get(groupId) ?? null;
				if (group?.slotted && !slotId) return;
				if (item.group === group && !group?.slotted) return;
				await actor.feats.insertFeat(item, { groupId, slotId });
				return;
			}
			await sheet?._onDropItem?.(event, data);
		} catch (error) {
			console.error(`${Manager.id} | party-hub feat drop failed`, error);
			ui.notifications.error(error?.message ?? String(error));
		}
	}

	/**
	 * Run one of the character sheet's own click handlers (`data-action`
	 * map returned by ActorSheetPF2e#activateClickListener — the sheet is
	 * constructed but never rendered). `holderData` becomes the dataset of a
	 * throwaway parent element (e.g. `{slug}` / `{itemId}` the handler looks
	 * up with `closest`), `targetData` the dataset of the clicked element.
	 */
	static async _sheetAction(actor, action, { holderData = {}, targetData = {}, shiftKey = false } = {}) {
		if (!actor || !this._canWrite(actor)) return;
		try {
			const handlers = actor.sheet?.activateClickListener?.(document.createElement("div"));
			const handler = handlers?.[action];
			if (typeof handler !== "function") {
				ui.notifications.warn(Manager.localize("partyHub.sheetActionUnavailable"));
				return;
			}
			const holder = document.createElement("div");
			Object.assign(holder.dataset, holderData);
			const target = document.createElement("button");
			target.dataset.action = action;
			Object.assign(target.dataset, targetData);
			holder.append(target);
			await handler({ target, currentTarget: target, type: "click", shiftKey: !!shiftKey, ctrlKey: false, metaKey: false, altKey: false }, target);
		} catch (error) {
			console.error(`${Manager.id} | party-hub sheet action "${action}" failed`, error);
			ui.notifications.error(error?.message ?? String(error));
		}
	}

	/** Tabs this actor can use (Spells only for real spellcasters). */
	static _availableTabs(actor) {
		return TABS.filter(
			(t) =>
				(t.id !== "spells" || this._hasSpells(actor)) &&
				((t.id !== "skills" && t.id !== "feats") || actor.isOfType("character"))
		);
	}

	static _tabOf(side, available = TABS) {
		const id = this._tabs[side];
		return available.some((t) => t.id === id) ? id : "actions";
	}

	/** Exactly one character assigned (the hub shows a single column). */
	static _isSingle() {
		return SIDES.filter((side) => this._assignedActor(side)).length === 1;
	}

	/**
	 * Tab click (one character only): the active tab closes / reopens the tab area, any other tab
	 * switches to it (opening the area if it was closed).
	 */
	static _setTab(side, id) {
		if (!SIDES.includes(side) || !TABS.some((t) => t.id === id)) return;
		// Two characters: the area never closes (user rule), the active tab click does nothing.
		const single = this._isSingle();
		if (!single) this._collapsed[side] = false;
		if (this._tabs[side] === id && !this._collapsed[side]) {
			if (!single) return;
			this._collapsed[side] = true;
		} else {
			if (this._tabs[side] !== id || this._collapsed[side]) this._scrollReset[side] = true;
			if (this._tabs[side] !== id) this._clearSpellDesc(side);
			this._tabs[side] = id;
			this._collapsed[side] = false;
		}
		this._render();
	}

	/* -------------------------------------------- */
	/*  Spells tab (port of the sheet's tab)        */
	/* -------------------------------------------- */

	/** Which Spells sub-tab a collection belongs to (the sheet's grouping). */
	static _spellTabOfCollection(collection) {
		const category = collection.entry?.category ?? collection.entry?.system?.prepared?.value;
		return category === "items" ? "activations" : category === "ritual" ? "rituals" : "known-spells";
	}

	/**
	 * Spellcasting collections that hold at least one spell, optionally only
	 * those of one Spells sub-tab ("known-spells" | "rituals" | "activations").
	 */
	static _spellCollections(actor, spellTab = null) {
		const collections = actor?.spellcasting?.collections;
		if (!collections) return [];
		return [...collections.values()].filter(
			(c) => c.entry && c.size > 0 && (!spellTab || this._spellTabOfCollection(c) === spellTab)
		);
	}

	/** Spells tab exists when ANY sub-tab has a spell (never for nothing at all — user rule). */
	static _hasSpells(actor) {
		return this._spellCollections(actor).length > 0 || this._spellConsumables(actor).length > 0;
	}

	/**
	 * Carried wands and scrolls that hold a spell (user request 2026-12-07).
	 * pf2e's own Activations sub-tab only lists "cast from items" spellcasting
	 * entries (category `items`, no spell list — nobody in the world has one),
	 * never the consumables themselves, so the hub lists these instead.
	 */
	static _spellConsumables(actor) {
		const consumables = actor?.itemTypes?.consumable ?? [];
		return consumables.filter((item) => ["wand", "scroll"].includes(item.category ?? item.system?.category) && !!item.system?.spell);
	}

	/** Port of pf2e's getSpellRankLabel ("Cantrips" / "1st Rank" …). */
	static _rankLabel(rank) {
		if (!rank) return game.i18n.localize("PF2E.Actor.Creature.Spellcasting.Cantrips");
		const rules = (this._ordinalRules ??= new Intl.PluralRules(game.i18n.lang, { type: "ordinal" }));
		const suffix = game.i18n.localize(`PF2E.OrdinalSuffixes.${rules.select(rank)}`);
		const ordinal = game.i18n.format("PF2E.OrdinalNumber", { value: rank, suffix });
		return game.i18n.format("PF2E.Item.Spell.Rank.Ordinal", { rank: ordinal });
	}

	/**
	 * Activations sub-tab, custom view (user design 2026-12-07 — NOT pf2e's one
	 * section per item): a **Scrolls** section, then a **Wands** section. Each =
	 * the Known Spells look: one stats line (Spell DC, attack d20, tradition +
	 * rank pill) and the spells grouped by rank ("1st Rank", …).
	 * Stats: pf2e itself casts a scroll/wand through a runtime `ItemSpellcasting`
	 * entry (`<itemId>-casting`, built in `CreaturePF2e#prepareData` from the
	 * best-DC entry that can cast it) — the section shows the best of those;
	 * if none of its items is castable, the actor's best-DC entry.
	 */
	static _activationsOf(actor) {
		const canWrite = this._canWrite(actor);
		const casters = actor.spellcasting?.filter?.((e) => !!e?.statistic?.dc) ?? [];
		const best = (entries) =>
			entries.reduce((top, e) => (!top || e.statistic.dc.value > top.statistic.dc.value ? e : top), null);
		const fallback = best(casters.filter((e) => e.category !== "items"));
		const spellOf = (item) => {
			try {
				return item.embeddedSpell ?? null;
			} catch {
				return null;
			}
		};
		const row = (item, spell) => {
			const glyph = this._spellGlyph(spell?.system?.time?.value);
			const uses = item.uses ?? item.system?.uses ?? {};
			const max = Number(uses.max) || 0;
			const quantity = Number(item.quantity ?? item.system?.quantity) || 0;
			return {
				id: item.id,
				name: spell?.name ?? item.name,
				itemName: item.name,
				img: spell?.img ?? item.img,
				glyph,
				glyphIcon: glyph ? this._glyphIcon(glyph) : null,
				timeText: glyph ? null : (spell?.system?.time?.value ?? ""),
				defense: spell?.defense?.label ?? "",
				range: spell?.system?.range?.value ?? "",
				// Wands: charges; scrolls: how many are carried.
				count: item.category === "wand" && max > 0 ? `${Number(uses.value) || 0}/${max}` : quantity > 1 ? `×${quantity}` : "",
				needsDraw: item.isEquipped === false,
				canWrite
			};
		};
		const all = this._spellConsumables(actor);
		return [
			{ id: "scroll", label: Manager.localize("partyHub.scrolls") },
			{ id: "wand", label: Manager.localize("partyHub.wands") }
		]
			.map((section) => {
				const items = all.filter((item) => (item.category ?? item.system?.category) === section.id);
				if (!items.length) return null;
				const entry =
					best(items.map((item) => actor.spellcasting?.get?.(`${item.id}-casting`)).filter((e) => e?.statistic?.dc)) ?? fallback;
				const stat = entry?.statistic?.getChatData?.() ?? null;
				const rank = Number(stat?.rank) || 0;
				// Rank groups, ascending (cantrips first).
				const byRank = new Map();
				for (const item of items) {
					const spell = spellOf(item);
					const r = spell?.isCantrip ? 0 : Number(spell?.rank) || 0;
					if (!byRank.has(r)) byRank.set(r, []);
					byRank.get(r).push(row(item, spell));
				}
				const groups = [...byRank.entries()]
					.sort(([a], [b]) => a - b)
					.map(([r, rows]) => ({
						id: r,
						label: this._rankLabel(r),
						rows: rows.sort((a, b) => a.name.localeCompare(b.name, game.i18n.lang))
					}));
				return {
					...section,
					stats: stat
						? {
								dc: stat.dc?.value ?? null,
								mod: this._signed(stat.check?.mod ?? 0),
								statSlug: stat.slug ?? null,
								tradition: stat.label ? game.i18n.localize(stat.label) : "",
								rank,
								rankLabel: game.i18n.localize(`PF2E.ProficiencyLevel${rank}`)
							}
						: null,
					groups
				};
			})
			.filter(Boolean);
	}

	/** Cast from a wand/scroll = the item's own Use (`ConsumablePF2e#consume`). */
	static async _useActivation(actor, itemId) {
		const item = actor?.items.get(itemId);
		if (!item || !this._canWrite(actor) || typeof item.consume !== "function") return;
		return item.consume();
	}

	/**
	 * Spells sub-tab buttons for a column: only non-empty ones, or all three
	 * with the "always show" setting. The row itself is hidden when only one
	 * button would show (user rule) — that group is shown directly.
	 */
	static _spellSubTabs(actor, side) {
		const always = this._flagSetting("alwaysShowSpellTabs");
		const filled = new Set(this._spellCollections(actor).map((c) => this._spellTabOfCollection(c)));
		if (this._spellConsumables(actor).length) filled.add("activations");
		const available = SPELL_TABS.filter((t) => always || filled.has(t.id));
		const stored = this._spellTabs[side];
		const active = available.some((t) => t.id === stored) ? stored : (available[0]?.id ?? "known-spells");
		return {
			active,
			show: available.length > 1,
			buttons: available.map((t) => ({ id: t.id, label: game.i18n.localize(t.labelKey), active: t.id === active }))
		};
	}

	static _setSpellTab(side, id) {
		if (!SIDES.includes(side) || !SPELL_TABS.some((t) => t.id === id) || this._spellTabs[side] === id) return;
		this._spellTabs[side] = id;
		this._scrollReset[side] = true;
		this._clearSpellDesc(side);
		this._render();
	}

	/* -------------------------------------------- */
	/*  Spell details (inline item summary)         */
	/* -------------------------------------------- */

	/** Close every expanded spell row of one column (or both). */
	static _clearSpellDesc(side = null) {
		for (const s of side ? [side] : SIDES) {
			this._spellDescOpen[s] = new Set();
			for (const key of [...this._spellDescCache.keys()]) if (key.startsWith(`${s}|`)) this._spellDescCache.delete(key);
		}
	}

	/**
	 * Unique key of a spell row inside its column: Known Spells / Rituals rows by
	 * entry + rank group + slot (the same spell may sit in several prepared slots),
	 * Activations rows by their scroll / wand item.
	 */
	static _spellRowKey(rowEl) {
		const { phActivation, phSpell, groupId, slotId } = rowEl.dataset;
		if (phActivation) return `a:${phActivation}`;
		const entryId = rowEl.closest("[data-ph-spell-entry]")?.dataset.phSpellEntry ?? "";
		return `s:${entryId}:${groupId ?? ""}:${slotId ?? phSpell}`;
	}

	/**
	 * Spell name click: expand/collapse the row's details. Off (default): only one
	 * open per column — opening another closes the previous one. "Keep several
	 * spell details open" setting: they stay open until the tab changes.
	 */
	static _toggleSpellDesc(side, key) {
		if (!SIDES.includes(side)) return;
		const open = this._spellDescOpen[side];
		const cacheKey = `${side}|${key}`;
		if (open.has(key)) {
			open.delete(key);
			this._spellDescCache.delete(cacheKey);
		} else {
			if (!this._flagSetting("keepSpellDetailsOpen")) this._clearSpellDesc(side);
			this._spellDescOpen[side].add(key);
			this._spellDescCache.delete(cacheKey);
		}
		this._render();
	}

	/**
	 * Fill an expanded spell row's details box — what the character sheet shows
	 * when a spell is expanded: pf2e's own `spell.getChatData()` for the row's
	 * cast rank (rarity/trait tags, "Base X Rank / Heightened (+N)", Cast / Range /
	 * Area / Targets / Defense / Duration lines, full description with the
	 * heightened entries) rendered through the system's `item-summary.hbs`, with
	 * its save label and Attack / Damage / Place template buttons (port of
	 * `ItemSummaryRenderer#renderItemSummary`). Cached HTML is shown at once so
	 * live re-renders don't flicker, then refreshed in the background.
	 */
	static async _fillSpellDesc(box, cacheKey, spell, castRank, fallbackItem = null) {
		if (!box) return;
		// A scroll/wand spell the character can't cast has no spellcasting entry
		// (no `<itemId>-casting`): pf2e's spell chat data is then raw, so show the
		// scroll/wand's own summary instead (no spell buttons).
		const useFallback = !!fallbackItem && !spell?.spellcasting;
		const doc = useFallback ? fallbackItem : spell;
		const wireSpell = useFallback ? null : spell;
		const cached = this._spellDescCache.get(cacheKey);
		if (cached !== undefined) {
			box.innerHTML = cached;
			this._wireSpellDesc(box, wireSpell);
		}
		if (!doc?.actor) {
			if (cached === undefined) box.innerHTML = `<p class="ph-none">—</p>`;
			return;
		}
		let html;
		try {
			const rollOptions = castRank && !useFallback ? { castRank: String(castRank) } : {};
			const chatData = await doc.getChatData({ secrets: doc.isOwner }, rollOptions);
			html = await foundry.applications.handlebars.renderTemplate("systems/pf2e/templates/actors/partials/item-summary.hbs", {
				item: doc,
				description: chatData.description,
				identified: game.user.isGM || !doc.isOfType?.("physical") || doc.isIdentified,
				isCreature: !useFallback && doc.actor?.isOfType?.("creature"),
				chatData,
				selfEffect: null,
				price: null
			});
		} catch (error) {
			console.error(`${Manager.id} | party-hub spell details failed for ${spell.name}`, error);
			html = cached ?? `<p class="ph-none">—</p>`;
		}
		// Closed meanwhile → don't resurrect the cache entry.
		const [side, key] = cacheKey.split("|");
		if (!this._spellDescOpen[side]?.has(key)) return;
		this._spellDescCache.set(cacheKey, html);
		if (html === cached || !box.isConnected) return;
		box.innerHTML = html;
		this._wireSpellDesc(box, wireSpell);
	}

	/**
	 * Wire one spell row (Known Spells / Rituals / Activations): the name toggles
	 * the details box; an open box gets filled and its pop-out icon opens the sheet.
	 * @param {HTMLElement} rowEl
	 * @param {() => Item|null} getSpell     the spell (re-resolved on use)
	 * @param {number|string|null} castRank  the row's cast rank (heightening)
	 * @param {(spell) => Item|null} popOutDoc  document whose sheet the pop-out opens
	 * @param {(() => Item|null)|null} getFallback  scroll/wand item (activations)
	 */
	static _wireSpellRowDesc(rowEl, getSpell, castRank, popOutDoc, getFallback = null) {
		const side = rowEl.closest("[data-side]")?.dataset.side;
		const key = this._spellRowKey(rowEl);
		rowEl.querySelector("[data-ph-spell-sheet], [data-ph-activation-sheet]")?.addEventListener("click", () =>
			this._toggleSpellDesc(side, key)
		);
		const box = rowEl.querySelector("[data-ph-spell-desc]");
		if (!box || !SIDES.includes(side)) return;
		const open = this._spellDescOpen[side].has(key);
		box.hidden = !open;
		rowEl.classList.toggle("ph-desc-open", open);
		if (!open) return;
		box.querySelector("[data-ph-spell-popout]")?.addEventListener("click", (event) => {
			event.stopPropagation();
			popOutDoc(getSpell())?.sheet?.render(true);
		});
		const content = box.querySelector("[data-ph-spell-desc-body]");
		this._fillSpellDesc(content, `${side}|${key}`, getSpell(), castRank, getFallback?.() ?? null).catch((error) =>
			console.error(`${Manager.id} | party-hub spell details failed`, error)
		);
	}

	/** The summary's own buttons, exactly like the sheet's renderItemSummary listeners. */
	static _wireSpellDesc(box, spell) {
		if (!spell?.actor?.isOfType?.("creature")) return;
		for (const btn of box.querySelectorAll("button[data-action]")) {
			btn.addEventListener("click", (event) => {
				event.stopPropagation();
				switch (btn.dataset.action) {
					case "spellAttack":
						return spell.rollAttack(event);
					case "spellDamage":
						return spell.rollDamage(event);
					case "spellTemplate":
						return spell.placeTemplate();
				}
			});
		}
	}

	/** A spell of an entry — activation spells live on their scroll/wand, not in actor.items. */
	static _spellOf(actor, entryId, spellId) {
		return actor?.spellcasting?.collections?.get(entryId)?.get(spellId) ?? actor?.items.get(spellId) ?? null;
	}

	/** The sheet's draw-item for activations whose scroll/wand/staff isn't held. */
	static async _drawItem(actor, itemId) {
		const item = actor?.inventory?.get(itemId);
		if (!item || !this._canWrite(actor)) return;
		return actor.changeCarryType(item, { carryType: "held", handsHeld: 1 });
	}

	/** Port of the system's getActionGlyph map (spell `system.time.value`). */
	static _spellGlyph(time) {
		const map = { 0: "F", free: "F", 1: "1", 2: "2", 3: "3", "1 or 2": "1/2", "1 to 3": "1 – 3", "2 or 3": "2/3", reaction: "R" };
		return map[String(time ?? "").toLowerCase().trim()] ?? null;
	}

	/**
	 * The sheet's own spellcasting data (CharacterSheetPF2e#prepareSpellcasting:
	 * `collection.entry.getSheetData({spells: collection})`), reshaped for the
	 * hub: one block per entry, groups (ranks) with slots, rows per spell slot.
	 */
	static async _spellsOf(actor, spellTab = "known-spells") {
		const collections = this._spellCollections(actor, spellTab);
		const entries = await Promise.all(
			collections.map(async (collection) => {
				try {
					return { collection, data: await collection.entry.getSheetData({ spells: collection }) };
				} catch (error) {
					console.error(`${Manager.id} | party-hub spell data failed for ${collection.entry?.name}`, error);
					return null;
				}
			})
		);
		const focus = actor.system?.resources?.focus;
		// On every entry: nested template loops can't reach the column's flag.
		const canWrite = this._canWrite(actor);
		return entries
			.filter(Boolean)
			.sort((a, b) => (a.data.sort ?? 0) - (b.data.sort ?? 0))
			.map(({ collection, data }) => {
				const stat = data.statistic ?? {};
				const rank = Number(stat.rank) || 0;
				const groups = (data.groups ?? [])
					.map((group) => {
						const rows = (group.active ?? [])
							.map((slot, index) => {
								// Empty prepared slot (sheet shows "Empty Slot" rows for these).
								if (!slot?.spell) return data.isPrepared ? { empty: true, slotId: index } : null;
								const spell = slot.spell;
								const glyph = this._spellGlyph(spell.system?.time?.value);
								return {
									spellId: spell.id,
									name: spell.name,
									img: spell.img,
									glyph,
									glyphIcon: glyph ? this._glyphIcon(glyph) : null,
									timeText: glyph ? null : (spell.system?.time?.value ?? ""),
									// Sheet columns (spell-collection.hbs): Defense + Range.
									defense: spell.defense?.label ?? "",
									range: spell.system?.range?.value ?? "",
									castRank: slot.castRank ?? spell.rank,
									// Activations: the sheet shows Draw instead of Cast while the
									// scroll/wand/staff isn't held (spell-collection.hbs).
									parentItemId: spell.parentItem?.id ?? null,
									needsDraw: spell.parentItem?.isEquipped === false,
									slotId: data.isPrepared ? index : null,
									hasSlot: !!data.isPrepared,
									expended: !!slot.expended,
									virtual: !!slot.virtual,
									canExpend: data.isPrepared && group.id !== "cantrips" && !slot.virtual,
									uses: slot.uses && Number.isFinite(Number(slot.uses.max)) ? { value: Number(slot.uses.value) || 0, max: Number(slot.uses.max) || 0 } : null
								};
							})
							.filter(Boolean);
						if (!rows.length) return null;
						// Port of spell-collection.hbs's header-row slots:
						//  cantrips without uses → "∞ / ∞"; focus pools → nothing (pips
						//  live on the entry); otherwise [value] / [max] inputs on the
						//  entry item (`system.slots.slot{n}.value|max`), value only when
						//  the group tracks it (spontaneous / flexible).
						const uses = group.uses;
						const infinite = group.id === "cantrips" && !uses;
						const slots =
							!infinite && !data.isFocusPool && uses && group.number !== undefined
								? {
										value: Number(uses.value) || 0,
										hasValue: uses.value !== undefined && uses.value !== null,
										max: Number(uses.max) || 0,
										number: group.number
									}
								: null;
						return {
							id: group.id,
							label: game.i18n.localize(group.label),
							infinite,
							slots,
							rows
						};
					})
					.filter(Boolean);
				return {
					id: data.id,
					name: data.name,
					canWrite,
					dc: stat.dc?.value ?? null,
					mod: this._signed(stat.check?.mod ?? 0),
					statSlug: stat.slug ?? null,
					tradition: stat.label ? game.i18n.localize(stat.label) : "",
					rank,
					rankLabel: game.i18n.localize(`PF2E.ProficiencyLevel${rank}`),
					isPrepared: !!data.isPrepared,
					// Rituals have no DC / attack line on the sheet.
					isRitual: !!data.isRitual || spellTab === "rituals",
					// Sheet shows "Spell Preparation" for prepared entries (character sheet only).
					canPrepare: canWrite && !!data.isPrepared && actor.isOfType("character"),
					isInnate: !!data.isInnate,
					isFocus: !!data.isFocusPool,
					focusPips: data.isFocusPool && focus?.max > 0 ? Array.from({ length: focus.max }, (_, i) => i < (focus.value ?? 0)) : null,
					groups
				};
			});
	}

	/**
	 * Open pf2e's Spell Preparation window for a prepared entry — the sheet's
	 * own "Spell Preparation" button. SpellPreparationApp is NOT exported, so
	 * this calls the character sheet's `open-spell-preparation` click handler:
	 * `ActorSheetPF2e#activateClickListener(el)` returns the handler map (it
	 * only binds a click listener on the throwaway element; the sheet is
	 * constructed but never rendered). The handler looks the entry up via the
	 * closest `[data-container-id]`, reuses an already-open window, and opens
	 * a new one otherwise. The window becomes a child of the hub (`_adoptChild`).
	 */
	static async _openSpellPreparation(actor, entryId) {
		const entry = actor?.items?.get(entryId);
		if (!entry?.isOfType?.("spellcastingEntry") || !entry.isPrepared || !this._canWrite(actor)) return;
		const appId = `spell-preparation-${entry.uuid}`;
		try {
			const handlers = actor.sheet?.activateClickListener?.(document.createElement("div"));
			const open = handlers?.["open-spell-preparation"];
			if (typeof open !== "function") {
				ui.notifications.warn(Manager.localize("partyHub.spellPreparationUnavailable"));
				return;
			}
			const holder = document.createElement("div");
			holder.dataset.containerId = entry.id;
			const target = document.createElement("button");
			holder.append(target);
			open({ target });
		} catch (error) {
			console.error(`${Manager.id} | party-hub spell preparation failed`, error);
			ui.notifications.error(error?.message ?? String(error));
			return;
		}
		await this._adoptChild(appId);
	}

	/**
	 * A spell dropped on a prepared slot (from the Spell Preparation window,
	 * whose rows publish `{type: "Item", uuid}`) — port of the character
	 * sheet's `_onSortItem` slot branch: `collection.prepareSpell(spell,
	 * groupId, slotId)`, which itself refuses cantrip/rank mismatches with
	 * the system's own warning and keeps the slot's expended state. Only
	 * spells already in THIS entry's collection are accepted.
	 */
	static async _dropSpellOnSlot(actor, entryId, groupIdRaw, slotIdRaw, event) {
		if (!actor || !this._canWrite(actor)) return;
		const collection = actor.spellcasting?.collections?.get(entryId);
		const slotId = Number(slotIdRaw);
		if (!collection?.entry?.isPrepared || !Number.isInteger(slotId)) return;
		const TextEditorImpl = foundry.applications.ux.TextEditor.implementation;
		const data = TextEditorImpl.getDragEventData(event);
		if (data?.type !== "Item" || !data.uuid) return;
		const dropped = await fromUuid(data.uuid);
		const spell = dropped?.isOfType?.("spell") && dropped.actor === actor ? collection.get(dropped.id) : null;
		if (!spell) {
			ui.notifications.warn(Manager.localize("partyHub.dropSpellInvalid"));
			return;
		}
		const groupId = groupIdRaw === "cantrips" ? "cantrips" : Number(groupIdRaw);
		try {
			await collection.prepareSpell(spell, groupId, slotId);
		} catch (error) {
			console.error(`${Manager.id} | party-hub prepare spell failed`, error);
			ui.notifications.error(error?.message ?? String(error));
		}
	}

	/** Sheet's cast-spell: the entry casts at the slot's rank (uses the slot / focus point / innate use). */
	static async _castSpell(actor, entryId, spellId, castRank, slotId) {
		if (!actor || !this._canWrite(actor)) return;
		const collection = actor.spellcasting?.collections?.get(entryId);
		const spell = collection?.get(spellId);
		const rank = Number(castRank);
		if (!collection || !spell || !Number.isInteger(rank) || rank < 1 || rank > 10) return;
		return spell.parentItem?.consume() ?? collection.entry.cast(spell, { rank, slotId: Number(slotId) || 0 });
	}

	/** Sheet's item-to-chat for spells (carries the cast rank). */
	static _spellToChat(actor, spellId, castRank, event, entryId = null) {
		const spell = this._spellOf(actor, entryId, spellId);
		if (!spell) return;
		return spell.toMessage(event, { data: { castRank: Number(castRank) || spell.rank } });
	}

	/** Sheet's toggle-slot-expended (prepared casters). */
	static async _toggleSlotExpended(actor, entryId, groupId, slotId, expended) {
		if (!actor || !this._canWrite(actor)) return;
		const group = groupId === "cantrips" ? "cantrips" : Number(groupId);
		return actor.spellcasting?.collections?.get(entryId)?.setSlotExpendedState(group, Number(slotId) || 0, !expended);
	}

	/** Slot inputs → entry item `system.slots.slot{n}.value|max` (the sheet's data-item-property inputs). */
	static async _setSlot(actor, entryId, number, field, raw) {
		const entry = actor?.items.get(entryId);
		if (!entry || !this._canWrite(actor) || !["value", "max"].includes(field)) return this._render();
		const n = Number(String(raw ?? "").trim());
		if (!Number.isFinite(n)) return this._render();
		await entry.update({ [`system.slots.slot${number}.${field}`]: Math.max(0, Math.round(n)) });
	}

	/** Innate uses → spell `system.location.uses.value` (sheet's input). */
	static async _setInnateUses(actor, spellId, raw) {
		const spell = actor?.items.get(spellId);
		if (!spell || !this._canWrite(actor)) return this._render();
		const n = Number(String(raw ?? "").trim());
		if (!Number.isFinite(n)) return this._render();
		const max = Number(spell.system?.location?.uses?.max) || 0;
		await spell.update({ "system.location.uses.value": Math.max(0, Math.min(max, Math.round(n))) });
	}

	/* -------------------------------------------- */
	/*  Inventory tab (port of the sheet's tab)     */
	/* -------------------------------------------- */

	/**
	 * Port of the sheet's Inventory tab data (ActorSheetPF2e#prepareInventory
	 * + prepareInventoryItem, coinage.hbs, encumbrance.hbs): the same seven
	 * sections, top-level items sorted by `sort`, container contents nested,
	 * coins, Bulk and invested totals. Empty sections are skipped (space).
	 */
	static _inventoryOf(actor) {
		const inv = actor.inventory;
		if (!inv) return null;
		const SECTION_DEFS = [
			{ label: "PF2E.Actor.Inventory.Section.WeaponsAndShields", types: ["weapon", "shield"] },
			{ label: "TYPES.Item.armor", types: ["armor"] },
			{ label: "TYPES.Item.equipment", types: ["equipment"] },
			{ label: "PF2E.Item.Consumable.Plural", types: ["consumable"] },
			{ label: "TYPES.Item.ammo", types: ["ammo"] },
			{ label: "TYPES.Item.treasure", types: ["treasure"] },
			{ label: "PF2E.Item.Container.Plural", types: ["backpack"] }
		];
		const isCharacter = actor.isOfType?.("character");
		const sections = SECTION_DEFS.map((s) => ({ label: game.i18n.localize(s.label), types: s.types, items: [] }));
		const sorted = [...inv.contents].sort((a, b) => (a.sort || 0) - (b.sort || 0));
		for (const item of sorted) {
			if (item.isInContainer) continue;
			sections.find((s) => s.types.includes(item.type))?.items.push(this._inventoryRow(item, isCharacter));
		}
		const coins = inv.currency ?? {};
		const bulk = inv.bulk;
		const invested = isCharacter ? inv.invested : null;
		return {
			sections: sections.filter((s) => s.items.length),
			coins: ["pp", "gp", "sp", "cp"].map((unit) => ({
				unit,
				value: Number(coins[unit]) || 0,
				label: game.i18n.localize(CONFIG.PF2E.currencies?.[unit] ?? unit),
				img: `systems/pf2e/icons/equipment/treasure/currency/${{ pp: "platinum", gp: "gold", sp: "silver", cp: "copper" }[unit]}-pieces.webp`
			})),
			bulk: bulk
				? {
						value: String(bulk.value ?? ""),
						encumberedAfter: String(bulk.encumberedAfter ?? ""),
						max: String(bulk.max ?? ""),
						pct: Math.max(0, Math.min(100, Number(bulk.maxPercentageInteger) || 0)),
						encumbered: !!bulk.isEncumbered,
						overMax: !!bulk.isOverMax
					}
				: null,
			invested: invested ? { value: invested.value, max: invested.max, over: invested.value > invested.max } : null
		};
	}

	/** One inventory row (recursive for container contents). */
	static _inventoryRow(item, isCharacter) {
		const isContainer = item.isOfType("backpack");
		const collapsed = isContainer ? !!item.system.collapsed : false;
		const equipped = item.system?.equipped ?? {};
		const capacity = isContainer && item.capacity ? item.capacity : null;
		const uses = item.uses;
		return {
			id: item.id,
			name: item.name,
			img: item.img,
			rarity: item.system?.traits?.rarity ?? "common",
			quantity: item.quantity,
			canEditQuantity: !(isContainer && item.contents.size > 0) && !(item.isOfType("treasure") && item.system.category === "credstick"),
			bulk: String(item.bulk ?? ""),
			temporary: !!item.isTemporary,
			uses: uses?.max && (uses.max > 1 || item.category === "wand") ? `${uses.value}/${uses.max}` : null,
			carryIcon: this._carryIcon(equipped),
			equipped: !!item.isEquipped,
			investable: isCharacter && !item.isStowed && item.isIdentified && item.isInvested !== null,
			invested: !!item.isInvested,
			// Sheet's item-line: hammer (repair-item) only while the item is damaged.
			damaged: !!item.isDamaged,
			consumable: item.isOfType("consumable"),
			isContainer,
			collapsed,
			capacity: capacity
				? {
						value: String(capacity.value ?? ""),
						max: String(capacity.max ?? ""),
						pct: Math.max(0, Math.min(100, Number(item.percentFull) || 0)),
						over: (Number(item.percentFull) || 0) > 100
					}
				: null,
			// Collapsed containers still render their contents (hidden by CSS) so the
			// inventory search can find and show items inside them.
			contents:
				isContainer
					? [...item.contents].sort((a, b) => (a.sort || 0) - (b.sort || 0)).map((c) => this._inventoryRow(c, isCharacter))
					: []
		};
	}

	/** The sheet's equipIcon inline (item-line.hbs) as {icon, hands} data. */
	static _carryIcon(equipped) {
		const type = equipped?.carryType;
		if (type === "held") return { hand: true, hands: equipped.handsHeld === 2 ? 2 : 1 };
		if (type === "stowed") return { icon: "fa-solid fa-box" };
		if (type === "dropped") return { icon: "fa-solid fa-grip-lines" };
		if (type === "implanted") return { icon: "fa-solid fa-plug" };
		return { icon: "fa-solid fa-shirt" };
	}

	/** Sheet's increase/decrease-quantity: 1, shift = 5, ctrl = 10. */
	static async _adjustQuantity(actor, itemId, sign, event) {
		const item = actor?.items.get(itemId);
		if (!item || !this._canWrite(actor)) return;
		const step = event?.ctrlKey ? 10 : event?.shiftKey ? 5 : 1;
		if (sign < 0) {
			if (item.quantity <= 0) return;
			return item.update({ "system.quantity": item.quantity - Math.min(item.quantity, step) });
		}
		return item.update({ "system.quantity": item.quantity + step });
	}

	/** Sheet's toggle-container (system.collapsed). */
	static async _toggleContainer(actor, itemId) {
		const item = actor?.items.get(itemId);
		if (!item?.isOfType?.("backpack") || !this._canWrite(actor)) return;
		return item.update({ "system.collapsed": !(item.system.collapsed ?? false) });
	}

	/**
	 * Sheet's open-carry-type-menu (CharacterSheetPF2e #t): the system's own
	 * carry-type.hbs in a locked tooltip, click → actor.changeCarryType.
	 */
	static async _openCarryMenu(actor, itemId, anchor) {
		const item = actor?.items.get(itemId);
		if (!item || !this._canWrite(actor)) return;
		if (document.body.querySelector("aside.locked-tooltip.carry-type-menu")) game.tooltip.dismissLockedTooltips();
		const html = await foundry.applications.handlebars.renderTemplate(
			"systems/pf2e/templates/actors/partials/carry-type.hbs",
			{ item, hasStowingContainers: actor.itemTypes.backpack.some((b) => b.system.stowing && !b.isInContainer) }
		);
		const list = document.createElement("ul");
		list.innerHTML = html;
		list.addEventListener("click", (event) => {
			const link = event.target.closest("a[data-carry-type]");
			if (!link) return;
			const carryType = link.dataset.carryType;
			const handsHeld = Number(link.dataset.handsHeld) || 0;
			const inSlot = "inSlot" in link.dataset;
			const current = item.system.equipped;
			if (carryType !== current.carryType || inSlot !== current.inSlot || (carryType === "held" && handsHeld !== current.handsHeld)) {
				actor.changeCarryType(item, { carryType, handsHeld, inSlot });
			}
			game.tooltip.dismissLockedTooltips();
		});
		game.tooltip.activate(anchor, { cssClass: "pf2e carry-type-menu", html: list, locked: true });
	}

	/* -------------------------------------------- */
	/*  Armor Class + shield (sheet sidebar block)  */
	/* -------------------------------------------- */

	/**
	 * Data for the port of the sheet sidebar's ARMOR CLASS block
	 * (templates/actors/character/partials/sidebar.hbs). Shield parts only
	 * when a shield is up (`attributes.shield.hp.max` — the sheet's own test);
	 * otherwise just AC (user rule: no shield → no shield UI at all).
	 */
	static _defenseOf(actor) {
		const ac = actor.system?.attributes?.ac ?? {};
		const shield = actor.system?.attributes?.shield ?? {};
		const hasShield = !!shield.hp?.max;
		const shieldPct = hasShield
			? Math.max(0, Math.min(100, Math.round(((Number(shield.hp.value) || 0) / shield.hp.max) * 100)))
			: 0;
		return {
			ac: ac.value ?? 0,
			acModifiersHtml: this._modifiersHtml(
				ac.modifiers ?? ac._modifiers ?? [],
				game.i18n.localize("PF2E.ArmorClassLabel")
			),
			shield: hasShield
				? {
						hp: shield.hp.value ?? 0,
						max: shield.hp.max,
						pct: shieldPct,
						ac: shield.ac ?? 0,
						hardness: shield.hardness ?? 0,
						brokenThreshold: shield.brokenThreshold ?? 0,
						broken: !!shield.broken,
						destroyed: !!shield.destroyed,
						// The sheet saves shield HP onto the HELD shield item
						// (CharacterSheetPF2e#_updateObject). Spell/effect shields
						// have no held item → read-only here.
						editable: !!actor.heldShield && this._canWrite(actor)
					}
				: null
		};
	}

	/** The sheet's modifiers-tooltip list (enabled + shown-disabled modifiers) as tooltip HTML. */
	static _modifiersHtml(modifiers, title) {
		const esc = foundry.utils.escapeHTML ?? ((s) => String(s));
		const rows = (modifiers ?? [])
			.filter((m) => m && (m.enabled || !m.hideIfDisabled))
			.map((m) => {
				const value = Number(m.modifier) || 0;
				const signed = value >= 0 ? `+${value}` : `${value}`;
				const type = game.i18n.localize(`PF2E.ModifierType.${m.type}`);
				return `<li class="${m.enabled ? "" : "ph-no-effect"}"><span class="ph-mod-type">${esc(type)}</span><span class="ph-mod-label">${esc(m.label ?? "")}</span><span class="ph-mod-value">${signed}</span></li>`;
			})
			.join("");
		return `<div class="ph-modifiers-tooltip"><h4>${esc(title ?? "")}</h4><ul>${rows}</ul></div>`;
	}

	/* -------------------------------------------- */
	/*  Level + XP, hero points (sheet header)      */
	/* -------------------------------------------- */

	/**
	 * Port of the sheet header's `.char-level` (header.hbs): level badge is
	 * display-only (user rule — no level logic), XP value editable with deltas.
	 * XP only exists on characters (`system.details.xp`).
	 */
	static _levelOf(actor) {
		const xp = actor.system?.details?.xp;
		return {
			value: actor.level ?? actor.system?.details?.level?.value ?? 0,
			xp: xp
				? {
						value: Number(xp.value) || 0,
						max: Number(xp.max) || 1000,
						// Sheet's own pct (prepared data, capped at 99.5), else computed.
						pct: Number.isFinite(xp.pct) ? xp.pct : Math.min(99.5, Math.round(((Number(xp.value) || 0) * 100) / (Number(xp.max) || 1000)))
					}
				: null
		};
	}

	/**
	 * Port of the sheet header's `headerResource` pips: hero points, or mythic
	 * points when the character has a mythic pool (same switch as the sheet).
	 */
	static _heroPointsOf(actor) {
		if (!actor.isOfType?.("character") || typeof actor.getResource !== "function") return null;
		const mythic = (actor.system?.resources?.mythicPoints?.max ?? 0) > 0;
		const resource = actor.getResource(mythic ? "mythic-points" : "hero-points");
		if (!resource || !(resource.max > 0)) return null;
		const label = game.i18n.localize(resource.label ?? "");
		return {
			slug: resource.slug,
			label,
			pips: Array.from({ length: resource.max }, (_, i) => i < resource.value),
			icon: resource.slug === "mythic-points" ? "fa-circle-m" : "fa-circle-h",
			tooltip: game.i18n.format("PF2E.Actor.ResourceRatio", { value: resource.value, max: resource.max, resource: label })
		};
	}

	/** Sheet's adjust-resource: click +1, right-click −1 (updateResource clamps). */
	static async _adjustResource(actor, slug, delta) {
		if (!actor || !this._canWrite(actor)) return;
		const resource = actor.getResource?.(slug);
		if (!resource) return;
		await actor.updateResource(slug, resource.value + delta);
	}

	/** Sheet's XP input: absolute value or a "+50" / "-10" delta, min 0. */
	static async _setXp(actor, raw) {
		if (!actor || !this._canWrite(actor) || !actor.system?.details?.xp) return this._render();
		const text = String(raw ?? "").trim();
		const current = Number(actor.system.details.xp.value) || 0;
		const n = /^[+-]/.test(text) ? current + Number(text) : Number(text);
		if (!Number.isFinite(n)) return this._render();
		await actor.update({ "system.details.xp.value": Math.max(0, Math.round(n)) });
	}

	/**
	 * Sheet's HP / Temp HP inputs (sidebar.hbs, data-allow-delta): absolute value
	 * or a "+5" / "-8" delta. Current HP clamps to 0..max, Temp HP to min 0.
	 * Same field the sheet writes — a delta does NOT consume Temp HP first.
	 */
	static async _setHp(actor, key, raw) {
		const hp = actor?.system?.attributes?.hp;
		if (!hp || !this._canWrite(actor) || !["value", "temp"].includes(key)) return this._render();
		const text = String(raw ?? "").trim();
		const current = Number(hp[key]) || 0;
		const n = /^[+-]/.test(text) ? current + Number(text) : Number(text);
		if (text === "" || !Number.isFinite(n)) return this._render();
		let next = Math.max(0, Math.round(n));
		if (key === "value") next = Math.min(Math.max(0, Number(hp.max) || 0), next);
		if (next === current) return this._render();
		await actor.update({ [`system.attributes.hp.${key}`]: next });
	}

	/* -------------------------------------------- */
	/*  Recovery row: dying, wounded, rest, dailies */
	/* -------------------------------------------- */

	/**
	 * Port of the sheet sidebar's `.hp-small` row (sidebar.hbs + dying-pips.hbs):
	 * recovery d20, Dying pips (skulls when maxed, Doomed as skulls), Wounded
	 * pips, Rest, plus pf2e-dailies' mug button. Characters only.
	 */
	static _recoveryOf(actor) {
		if (!actor.isOfType?.("character")) return null;
		const attrs = actor.system?.attributes ?? {};
		const dyingValue = Number(attrs.dying?.value) || 0;
		const dyingMax = Number(attrs.dying?.max) || 0;
		const doomed = Number(attrs.doomed?.value) || 0;
		const woundedValue = Number(attrs.wounded?.value) || 0;
		const woundedMax = Number(attrs.wounded?.max) || 0;
		const maxed = dyingValue >= dyingMax;
		const pips = (n, cls) => Array.from({ length: Math.max(0, n) }, () => cls);
		const dyingPips = maxed
			? pips(dyingMax + doomed, "fa-solid fa-skull")
			: [
					...pips(dyingValue, "fa-solid fa-circle-x"),
					...pips(dyingMax - dyingValue, "fa-regular fa-circle"),
					...pips(doomed, "fa-solid fa-skull")
				];
		const woundedPips = [
			...pips(woundedValue, "fa-solid fa-dot-circle"),
			...pips(woundedMax - woundedValue, "fa-regular fa-circle")
		];
		return {
			canRecover: dyingValue > 0,
			dyingPips,
			woundedPips,
			dailies: this._dailiesOf(actor)
		};
	}

	/** pf2e-dailies mug button state (module optional; same rules as its sheet icon). */
	static _dailiesOf(actor) {
		const api = this._dailiesApi();
		if (!api) return null;
		const canPrep = !!api.canPrepareDailies?.(actor);
		return {
			canPrep,
			tooltip: canPrep
				? game.i18n.localize("pf2e-dailies.sheet.title")
				: (api.getDailiesSummary?.(actor) ?? game.i18n.localize("pf2e-dailies.sheet.unrested"))
		};
	}

	/**
	 * pf2e-dailies' API. NOT on `game.modules.get(id).api`: its foundry-helpers
	 * MODULE.register defines `game.dailies = {active, api, ...}` (global name =
	 * id minus "pf2e-", camelCased) at init.
	 */
	static _dailiesApi() {
		if (!game.modules.get("pf2e-dailies")?.active) return null;
		const api = game.dailies?.api;
		return typeof api?.openDailiesInterface === "function" ? api : null;
	}

	/** Sheet's adjust-condition-value: click +1 (capped at the attribute max), right-click −1. */
	static async _adjustCondition(actor, slug, delta) {
		if (!actor || !this._canWrite(actor)) return;
		const condition = slug === "dying" ? "dying" : "wounded";
		if (delta > 0) await actor.increaseCondition(condition, { max: actor.system.attributes[condition]?.max });
		else await actor.decreaseCondition(condition);
	}

	/** Sheet's recovery-check (only while Dying). */
	static _rollRecovery(actor, event) {
		if (!actor || !this._canWrite(actor) || !(actor.system?.attributes?.dying?.value > 0)) return;
		return actor.rollRecovery(event);
	}

	/* -------------------------------------------- */
	/*  Per-column panels (Rest, Coins)             */
	/* -------------------------------------------- */

	/**
	 * A column can show a panel in place of its body (portrait/HP/…/tabs):
	 * `_sidePanels[side]` = null | "rest" | "coins". Only that column changes;
	 * the other keeps working and live-updating.
	 */
	static _setSidePanel(side, panel) {
		if (!SIDES.includes(side)) return;
		this._sidePanels[side] = panel ?? null;
		if (panel === "coins") this._coinDrafts[side] = this._newCoinDraft();
		if (panel === "trade") (this._tradeDrafts ??= {})[side] = { target: "" };
		if (panel === "create") (this._createDrafts ??= {})[side] ??= { type: CREATE_ITEM_TYPES[0] };
		this._renderNow();
	}

	/* -------------------------------------------- */
	/*  Create Item (one button for every section)  */
	/* -------------------------------------------- */

	/**
	 * Port of the sheet's `create-item` handler (CharacterSheetPF2e #c) for the
	 * inventory types: an item named like the system's placeholder
	 * ("New Armor"…), created on the actor; then its sheet opens (user choice).
	 * The panel closes BEFORE the await so live re-renders can't race it.
	 */
	static async _createItem(side) {
		const actor = this._assignedActor(side);
		const type = this._createDrafts?.[side]?.type;
		this._setSidePanel(side, null);
		if (!actor || !this._canWrite(actor) || !CREATE_ITEM_TYPES.includes(type)) return;
		if (this._createBusy) return;
		this._createBusy = true;
		try {
			const name = game.i18n.localize(`PF2E.NewPlaceholders.${CREATE_ITEM_PLACEHOLDERS[type]}`);
			const [item] = (await actor.createEmbeddedDocuments("Item", [{ name, type }])) ?? [];
			item?.sheet?.render(true);
		} catch (error) {
			console.error(`${Manager.id} | party-hub create item failed`, error);
			ui.notifications.error(error?.message ?? String(error));
		} finally {
			this._createBusy = false;
		}
	}

	/* -------------------------------------------- */
	/*  Request Trade (pf2e's native trade window)  */
	/* -------------------------------------------- */

	/**
	 * Party members this character can trade with: the pf2e Party's
	 * characters/NPCs (fallback: player-owned characters), never the character
	 * itself. `available` mirrors what the native request needs: another
	 * active user who owns the partner (players first, a GM as fallback —
	 * the same pick as the Actors sidebar's Request Trade).
	 */
	static _tradePartners(actor) {
		const party = game.actors.party;
		const members = party?.members?.length
			? party.members.filter((m) => m?.isOfType?.("character", "npc"))
			: game.actors.filter((a) => a.isOfType("character") && a.hasPlayerOwner);
		return members
			.filter((m) => m.id !== actor.id && m.uuid !== actor.uuid)
			.map((m) => {
				const available = game.users.some((u) => u.active && !u.isSelf && m.testUserPermission(u, "OWNER"));
				return { id: m.id, name: m.name, available };
			})
			.sort((a, b) => a.name.localeCompare(b.name, game.i18n.lang));
	}

	/**
	 * Start pf2e's native trade with the chosen partner. pf2e's TradeDialog is
	 * NOT exported, so this runs the Actors sidebar's own "Request Trade"
	 * context-menu action (ActorDirectoryPF2e#_getEntryContextOptions). That
	 * action takes "self" from the single controlled token, else the user's
	 * assigned character — both are pointed at this column's character for
	 * the one SYNCHRONOUS call (the trade args are built before its first
	 * await) and restored right after. Everything else (canTrade, reach
	 * enforcement, the partner's prompt, the trade window) is the system's.
	 */
	static async _requestTrade(side) {
		const actor = this._assignedActor(side);
		const targetId = this._tradeDrafts?.[side]?.target;
		const target = targetId ? game.actors.get(targetId) : null;
		if (!actor || !this._canWrite(actor)) return;
		if (!target) {
			ui.notifications.warn(Manager.localize("partyHub.trade.pick"));
			return;
		}
		if (!this._tradePartners(actor).find((p) => p.id === target.id)?.available) {
			ui.notifications.warn(Manager.localize("partyHub.trade.offline", { name: target.name }));
			return;
		}
		if (foundry.applications.instances.has("trade-dialog")) {
			ui.notifications.warn(Manager.localize("partyHub.trade.busy"));
			return;
		}
		const menuLabel = game.i18n.localize("PF2E.TradeDialog.Request.MenuLabel");
		const option = ui.actors?._getEntryContextOptions?.()?.find(
			(o) => o?.label === menuLabel || o?.label === "PF2E.TradeDialog.Request.MenuLabel" || String(o?.icon ?? "").includes("money-bill-transfer")
		);
		if (typeof option?.onClick !== "function") {
			ui.notifications.warn(Manager.localize("partyHub.trade.unavailable"));
			return;
		}
		this._setSidePanel(side, null);
		const user = game.user;
		const layer = canvas?.tokens ?? null;
		const characterDesc = Object.getOwnPropertyDescriptor(user, "character");
		const controlledDesc = layer ? Object.getOwnPropertyDescriptor(layer, "controlled") : undefined;
		try {
			Object.defineProperty(user, "character", { get: () => actor, configurable: true, enumerable: true });
			if (layer) Object.defineProperty(layer, "controlled", { get: () => [], configurable: true });
			option.onClick(null, { dataset: { entryId: target.id } });
		} catch (error) {
			console.error(`${Manager.id} | party-hub request trade failed`, error);
			ui.notifications.error(error?.message ?? String(error));
		} finally {
			if (characterDesc) Object.defineProperty(user, "character", characterDesc);
			else delete user.character;
			if (layer) {
				if (controlledDesc) Object.defineProperty(layer, "controlled", controlledDesc);
				else delete layer.controlled;
			}
		}
		// The trade window opens once the partner accepts (up to ~35 s).
		await this._adoptChild("trade-dialog", 40000);
	}

	/** Re-render even if a live-update guard would skip it (explicit user action). */
	static _renderNow() {
		if (this._window?.rendered) this._window.render({ focus: false })?.catch?.((error) => this._logRenderError(error));
	}

	/** Render failures must be visible (a swallowed one hid the coins-panel bug). */
	static _logRenderError(error) {
		console.error(`${Manager.id} | party-hub render failed`, error);
	}

	/** Rest button → that column's Rest panel (no popup window). */
	static _openRestView(actor, side) {
		if (!actor || !this._canWrite(actor)) return;
		this._setSidePanel(side, "rest");
	}

	/** Rest panel "Yes": the system's own rest, its confirm dialog skipped (we just asked). */
	static async _confirmRest(side) {
		const actor = this._assignedActor(side);
		this._setSidePanel(side, null);
		if (!actor || !this._canWrite(actor)) return;
		await game.pf2e.actions.restForTheNight({ actors: actor, skipDialog: true });
	}

	static _newCoinDraft() {
		return { mode: "add", pp: "", gp: "", sp: "", cp: "", combineStacks: true, removeByValue: false };
	}

	/** Context for a column's panel (replaces the column body). */
	static _panelContext(side, actor) {
		const panel = this._sidePanels[side];
		if (panel === "trade") {
			const draft = ((this._tradeDrafts ??= {})[side] ??= { target: "" });
			const partners = actor ? this._tradePartners(actor) : [];
			return {
				trade: true,
				title: game.i18n.localize("PF2E.TradeDialog.Request.MenuLabel"),
				prompt: Manager.localize("partyHub.trade.prompt"),
				none: Manager.localize("partyHub.trade.none"),
				choose: Manager.localize("partyHub.trade.choose"),
				offlineTag: Manager.localize("partyHub.trade.offlineTag"),
				partners: partners.map((p) => ({ ...p, selected: p.id === draft.target })),
				canSubmit: partners.some((p) => p.id === draft.target && p.available)
			};
		}
		if (panel === "create") {
			const draft = ((this._createDrafts ??= {})[side] ??= { type: CREATE_ITEM_TYPES[0] });
			return {
				create: true,
				title: Manager.localize("partyHub.createItem.title"),
				prompt: Manager.localize("partyHub.createItem.prompt"),
				submit: Manager.localize("partyHub.createItem.submit"),
				types: CREATE_ITEM_TYPES.map((type) => ({
					type,
					label: game.i18n.localize(`TYPES.Item.${type}`),
					selected: type === draft.type
				}))
			};
		}
		if (panel === "rest") {
			return {
				rest: true,
				prompt: game.i18n.localize("PF2E.Action.RestForTheNight.Prompt"),
				title: game.i18n.localize("PF2E.Action.RestForTheNight.Label")
			};
		}
		if (panel === "coins") {
			const draft = (this._coinDrafts[side] ??= this._newCoinDraft());
			const add = draft.mode !== "remove";
			return {
				coins: true,
				add,
				title: game.i18n.localize(add ? "PF2E.AddCoinsTitle" : "PF2E.RemoveCoinsTitle"),
				addLabel: game.i18n.localize("PF2E.AddCoinsTitle"),
				removeLabel: game.i18n.localize("PF2E.RemoveCoinsTitle"),
				combineLabel: game.i18n.localize("PF2E.AddCoinsCombineStacksLabel"),
				byValueLabel: game.i18n.localize("PF2E.RemoveCoinsByValueLabel"),
				combineStacks: draft.combineStacks,
				removeByValue: draft.removeByValue,
				denominations: ["pp", "gp", "sp", "cp"].map((key) => ({
					key,
					label: game.i18n.localize(CONFIG.PF2E.currencies?.[key] ?? key),
					img: `systems/pf2e/icons/equipment/treasure/currency/${{ pp: "platinum", gp: "gold", sp: "silver", cp: "copper" }[key]}-pieces.webp`,
					value: draft[key]
				}))
			};
		}
		return null;
	}

	/**
	 * Coins panel submit — port of the system's UpdateCurrencyDialog handler:
	 * add → inventory.addCurrency(coins, {combineStacks}); remove →
	 * inventory.removeCurrency(coins, {byValue}) (false = not enough coins).
	 */
	static async _submitCoins(side) {
		const actor = this._assignedActor(side);
		const draft = this._coinDrafts[side];
		if (!actor || !draft || !this._canWrite(actor)) return;
		const coins = {
			pp: Math.max(0, Math.floor(Number(draft.pp) || 0)),
			gp: Math.max(0, Math.floor(Number(draft.gp) || 0)),
			sp: Math.max(0, Math.floor(Number(draft.sp) || 0)),
			cp: Math.max(0, Math.floor(Number(draft.cp) || 0))
		};
		if (this._coinBusy[side]) return;
		const remove = draft.mode === "remove";
		const byValue = !!draft.removeByValue;
		const combineStacks = !!draft.combineStacks;
		// Validate BEFORE closing: removeCurrency's own "not enough" rules
		// (byValue: total copper value; exact: every denomination on hand).
		if (remove && !this._canRemoveCoins(actor, coins, byValue)) {
			ui.notifications.warn("PF2E.ErrorMessage.NotEnoughCoins", { localize: true });
			return;
		}
		// Close the panel FIRST, then change the coins. Closing after the await
		// raced the hub's own live re-render (item hooks fire mid-update) and
		// left the panel up until a second click — which added coins twice.
		this._coinBusy[side] = true;
		this._setSidePanel(side, null);
		try {
			if (remove) {
				const ok = await actor.inventory.removeCurrency(coins, { byValue });
				if (!ok) ui.notifications.warn("PF2E.ErrorMessage.NotEnoughCoins", { localize: true });
			} else {
				await actor.inventory.addCurrency(coins, { combineStacks });
			}
		} catch (error) {
			console.error(`${Manager.id} | party-hub coins update failed`, error);
			ui.notifications.error(error?.message ?? String(error));
		} finally {
			this._coinBusy[side] = false;
		}
	}

	/**
	 * Item dropped on the Inventory tab — the character sheet's own drop path
	 * (`ActorSheetPF2e#_onDropItem`, called on the constructed-but-unrendered
	 * sheet with the already-parsed drag data): items from the sidebar or a
	 * compendium are created (compendium physical items sized for the actor),
	 * items from another actor are MOVED with the system's quantity dialog
	 * (`moveItemBetweenActors`), and a drop on a container row
	 * (`li[data-is-container][data-item-id]`) stows it inside. Only physical
	 * items are accepted here (it's the inventory).
	 *
	 * The character's OWN items (dragged from the hub's rows): dropped on a
	 * container row (or any row inside it) → stowed in that container;
	 * dropped anywhere else while inside a container → taken out. Both via
	 * the system's `actor.stowOrUnstow(item, container | null)` (the same
	 * call the sheet's inventory drop uses; it refuses container cycles).
	 */
	static async _dropIntoInventory(actor, event, data, containerId = null) {
		if (!actor || !this._canWrite(actor)) return;
		if (data?.type !== "Item" || !data.uuid) return;
		try {
			const item = await fromUuid(data.uuid);
			if (!item) return;
			// Spells (Compendium Browser, Quick Insert, sidebar…) → the sheet's own
			// "create a scroll / wand" window, exactly like dropping on its Inventory tab.
			// (The character's own spell: the sheet only re-sorts it, so nothing here.)
			if (item.isOfType?.("spell")) {
				if (item.actor?.uuid === actor.uuid) return;
				return this._dropSpellAsConsumable(actor, event, data);
			}
			if (!item.isOfType?.("physical")) {
				ui.notifications.warn(Manager.localize("partyHub.dropNotPhysical"));
				return;
			}
			if (item.actor?.uuid === actor.uuid) {
				const container = containerId ? actor.items.get(containerId) : null;
				const current = item.system?.containerId ?? null;
				if (container && container.id !== item.id && container.isOfType?.("backpack")) {
					if (current !== container.id) await actor.stowOrUnstow(item, container);
				} else if (!container && current) {
					await actor.stowOrUnstow(item, null);
				}
				return;
			}
			const sheet = actor.sheet;
			if (typeof sheet?._onDropItem !== "function") {
				ui.notifications.warn(Manager.localize("partyHub.sheetActionUnavailable"));
				return;
			}
			await sheet._onDropItem(event, data);
		} catch (error) {
			console.error(`${Manager.id} | party-hub inventory drop failed`, error);
			ui.notifications.error(error?.message ?? String(error));
		}
	}

	/**
	 * A spell dropped on the Inventory tab → pf2e's private consumable dialog
	 * (choose Scroll / Wand / Cantrip Deck…, rank; GM + Alt = mystified), the
	 * same window the character sheet opens. That dialog class is NOT exported;
	 * the sheet's `_handleDroppedItem` only opens it when its own Inventory tab
	 * is active (`this._tabs[0].active === "inventory"`) and the drop isn't on
	 * an `.item-container`. The hub's sheet is constructed but never rendered,
	 * so its tab state is flipped to "inventory" for this one drop and restored
	 * afterwards. Rituals are added as spells and cantrips do nothing — both the
	 * sheet's own behavior.
	 */
	static async _dropSpellAsConsumable(actor, event, data) {
		const sheet = actor.sheet;
		const tabs = sheet?._tabs?.[0];
		if (typeof sheet?._onDropItem !== "function" || !tabs) {
			ui.notifications.warn(Manager.localize("partyHub.sheetActionUnavailable"));
			return;
		}
		const previous = tabs.active;
		tabs.active = "inventory";
		try {
			await sheet._onDropItem(event, data);
		} finally {
			tabs.active = previous;
		}
	}

	/** Mirror of InventoryPF2e#removeCurrency's failure checks (pf2e.mjs ~33324). */
	static _canRemoveCoins(actor, coins, byValue) {
		const have = actor.inventory?.currency;
		if (!have) return false;
		const value = (c) => (Number(c.pp) || 0) * 1000 + (Number(c.gp) || 0) * 100 + (Number(c.sp) || 0) * 10 + (Number(c.cp) || 0);
		if (value(coins) > (Number(have.copperValue) || value(have))) return false;
		if (byValue) return true;
		return ["pp", "gp", "sp", "cp"].every((d) => (coins[d] || 0) <= (Number(have[d]) || 0));
	}

	/**
	 * Open pf2e-dailies' Daily Preparations window and make it a native child
	 * of the hub (`_adoptChild`), so it opens in / follows the hub's window.
	 */
	static async _openDailies(actor) {
		const api = this._dailiesApi();
		if (!actor || !api?.canPrepareDailies?.(actor) || !actor.isOwner) return;
		await api.openDailiesInterface(actor);
		await this._adoptChild(`pf2e-dailies-interface-${actor.uuid}`);
	}

	/**
	 * Make a window opened from the hub (Spell Preparation, Trade, Daily prep —
	 * all ApplicationV2, opened by system/module code we can't construct
	 * ourselves) a native core v14 CHILD of the hub via `renderChild`:
	 * - hub natively detached → the child is moved into the hub's browser
	 *   window (core `#adoptIntoWindow`), drags/z-order are core's;
	 * - hub on the main screen → it's only registered, so it follows the hub
	 *   when the hub is detached / re-attached later.
	 * Either way the child keeps core's own Detach button (children may detach
	 * into their own window).
	 */
	static async _adoptChild(appId, timeout) {
		const app = await this._waitForApp(appId, timeout);
		const hub = this._window;
		if (!app || !hub?.rendered) return;
		try {
			await hub.renderChild(app);
		} catch (error) {
			console.error(`${Manager.id} | party-hub renderChild failed for ${appId}`, error);
			return;
		}
		if (hub.window?.windowId) this._centerInWindow(app);
	}

	/**
	 * Center a child inside the detached hub's browser window. Core's
	 * `#adoptIntoWindow` keeps the main-screen left/top and only clamps it to
	 * the (smaller) detached viewport, which pushed children into the
	 * bottom-right corner. Core's `_updatePosition` clamps again, so a child
	 * larger than the window ends up at the top-left instead of off-screen.
	 */
	static _centerInWindow(app) {
		const el = app?.element;
		if (!el || typeof app.setPosition !== "function") return;
		const { clientWidth, clientHeight } = el.ownerDocument.documentElement;
		const { width, height } = el.getBoundingClientRect();
		app.setPosition({
			left: Math.max(0, Math.round((clientWidth - width) / 2)),
			top: Math.max(0, Math.round((clientHeight - height) / 2))
		});
	}

	/** Poll for a rendered ApplicationV2 by id (dailies builds its data async first). */
	static async _waitForApp(id, timeout = 5000) {
		const step = 50;
		for (let waited = 0; waited <= timeout; waited += step) {
			const app = foundry.applications.instances.get(id);
			if (app?.rendered && app.element) return app;
			await new Promise((r) => setTimeout(r, step));
		}
		return null;
	}

	/* -------------------------------------------- */
	/*  Perception + Initiative (sheet sidebar)     */
	/* -------------------------------------------- */

	/**
	 * Port of the sheet sidebar's Perception + Initiative blocks
	 * (templates/actors/character/partials/sidebar.hbs): perception modifier,
	 * rank, condensed senses (the sheet's condenseSenses), initiative modifier,
	 * the statistic dropdown (Perception + every skill, sorted like
	 * selectOptions sort=true) and the d20's enabled state (toggleInitiativeLink).
	 */
	static _mobilityOf(actor) {
		// IWR: the sheet sidebar lists `attributes.{immunities,weaknesses,resistances}`
		// as tags using each entry's own `label` (value + exceptions included).
		const attrs = actor.attributes ?? actor.system?.attributes ?? {};
		const iwr = [
			{ key: "immunities", labelKey: "PF2E.ImmunitiesLabel" },
			{ key: "weaknesses", labelKey: "PF2E.WeaknessesLabel" },
			{ key: "resistances", labelKey: "PF2E.ResistancesLabel" }
		]
			.map(({ key, labelKey }) => ({
				key,
				label: game.i18n.localize(labelKey),
				tags: (attrs[key] ?? []).map((entry) => ({ type: entry.type, label: entry.label ?? entry.type }))
			}));

		// Speeds: port of the character sheet's speeds list (tabs/character.hbs):
		// value + breakdown tooltip, or a d20 that runs the Swim/Climb action
		// when the creature has no such speed, else an em dash.
		const icons = {
			land: "fa-person-running",
			swim: "fa-person-swimming",
			climb: "fa-mountain",
			fly: "fa-feather-pointed",
			burrow: "fa-water-ladder"
		};
		const movement = actor.system?.movement?.speeds ?? null;
		const speeds = movement
			? Object.keys(icons).map((slug) => {
					const speed = movement[slug];
					const value = speed?.value || null;
					return {
						slug,
						icon: icons[slug],
						label: game.i18n.localize(`PF2E.Actor.Speed.Type.${slug.capitalize()}`),
						value,
						breakdown: speed?.breakdown ?? null,
						action: ["swim", "climb"].includes(slug) && !value && game.pf2e.actions?.[slug] ? slug : null
					};
				})
			: [];
		return { iwr, speeds };
	}

	/**
	 * Inventory search: hides rows in place (no re-render, so typing keeps
	 * focus). A row shows when its name matches or any item inside it does;
	 * a matching container shows all its contents. Sections with no visible
	 * rows are hidden with their header; a "no matches" line appears when
	 * nothing is left.
	 */
	static _filterInventory(scroll, term) {
		if (!scroll) return;
		const q = String(term ?? "").trim().toLocaleLowerCase();
		scroll.classList.toggle("ph-searching", !!q); // opens closed containers (CSS)
		const hide =(el, hidden) => el?.classList.toggle("ph-inv-filtered", hidden);
		const visit = (li, forced) => {
			const name = li.querySelector(":scope > .ph-inv-line .ph-inv-name")?.textContent ?? "";
			const self = forced || !q || name.toLocaleLowerCase().includes(q);
			let child = false;
			li.querySelectorAll(":scope > .ph-inv-contents > .ph-inv-item").forEach((c) => {
				if (visit(c, self)) child = true;
			});
			const show = self || child;
			hide(li, !show);
			return show;
		};
		let total = 0;
		let lists = 0;
		scroll.querySelectorAll(":scope > .ph-inv-list").forEach((ul) => {
			lists++;
			let shown = 0;
			ul.querySelectorAll(":scope > .ph-inv-item").forEach((li) => {
				if (visit(li, false)) shown++;
			});
			hide(ul, !shown);
			const head = ul.previousElementSibling;
			if (head?.classList.contains("ph-inv-header")) hide(head, !shown);
			total += shown;
		});
		let none = scroll.querySelector(":scope > .ph-inv-nomatch");
		const empty = !!q && lists > 0 && total === 0;
		if (empty && !none) {
			none = scroll.ownerDocument.createElement("p");
			none.className = "ph-none ph-inv-nomatch";
			none.textContent = Manager.localize("partyHub.noSearchMatches");
			scroll.append(none);
		}
		hide(none, !empty);
	}

	/**
	 * Slow back-and-forth auto-scroll for an overflowing list: wait, scroll
	 * down, wait at the bottom, scroll back up, repeat. Paused while hovered
	 * (manual wheel/scrollbar scrolling works then). The loop ends by itself
	 * once the element leaves the DOM, and uses the element's own window so
	 * it keeps running in a detached window.
	 *
	 * Every hub re-render (button clicks, actor updates) replaces the list
	 * element, so the scroll position, direction and pause live in
	 * `_autoScrollState` under `key` (actor id + IWR kind) and the new element
	 * continues exactly where the old one was instead of restarting at the top.
	 */
	static _autoScrollState = new Map();

	static _autoScroll(el, key, axis = "y") {
		const SPEED = axis === "x" ? 20 : 14; // px per second
		const PAUSE = 1500; // ms at each end
		// axis "x" = right then back left (one-line minimized IWR rows), "y" = down/up.
		const prop = axis === "x" ? "scrollLeft" : "scrollTop";
		const range = () => (axis === "x" ? el.scrollWidth - el.clientWidth : el.scrollHeight - el.clientHeight);
		const frame = (fn) => (el.ownerDocument?.defaultView ?? window).requestAnimationFrame(fn);
		let state = key ? this._autoScrollState.get(key) : null;
		if (!state) {
			state = { pos: 0, dir: 1, pauseUntil: Date.now() + PAUSE };
			if (key) this._autoScrollState.set(key, state);
		}
		el[prop] = state.pos;
		let last = null;
		let hovered = el.matches(":hover");
		el.addEventListener("pointerenter", () => (hovered = true));
		el.addEventListener("pointerleave", () => {
			hovered = false;
			state.pos = el[prop];
			last = null;
			state.pauseUntil = Date.now() + PAUSE;
		});
		el.addEventListener("scroll", () => {
			if (hovered) state.pos = el[prop]; // remember manual scrolling too
		});
		const step = () => {
			if (!el.isConnected) return;
			const now = Date.now();
			const max = range();
			if (max <= 1 || hovered || now < state.pauseUntil) {
				last = null;
				return frame(step);
			}
			if (last !== null) {
				state.pos = Math.min(max, Math.max(0, state.pos + (state.dir * SPEED * (now - last)) / 1000));
				el[prop] = state.pos;
				if ((state.dir > 0 && state.pos >= max) || (state.dir < 0 && state.pos <= 0)) {
					state.dir = -state.dir;
					state.pauseUntil = now + PAUSE;
					last = null;
					return frame(step);
				}
			}
			last = now;
			frame(step);
		};
		frame(step);
	}

	/** The sheet's `use-action` for a speed row (Swim / Climb without a speed). */
	static _useSpeedAction(actor, slug, event) {
		const action = game.pf2e.actions?.[slug];
		if (!actor || typeof action !== "function") return;
		try {
			const result = action({ event, actors: [actor] });
			result?.catch?.((error) => console.warn(`${Manager.id} | party-hub ${slug} action failed`, error));
		} catch (error) {
			console.warn(`${Manager.id} | party-hub ${slug} action failed`, error);
		}
	}

	static _awarenessOf(actor) {
		const perception = actor.perception ?? null;
		const initiative = actor.initiative ?? null;
		const result = { perception: null, initiative: null };
		if (perception) {
			const senses = perception.senses?.contents ?? [];
			const types = senses.map((s) => s.type);
			const drop = new Set();
			if (types.includes("greater-darkvision")) drop.add("low-light-vision").add("darkvision");
			if (types.includes("darkvision")) drop.add("low-light-vision");
			const rank = Number(perception.rank) || 0;
			result.perception = {
				mod: this._signed(perception.mod),
				rank,
				rankLabel: game.i18n.localize(`PF2E.ProficiencyLevel${rank}`),
				modifiersHtml: this._modifiersHtml(
					perception.check?.modifiers ?? perception.modifiers ?? [],
					game.i18n.localize("PF2E.PerceptionHeader")
				),
				senses: senses
					.filter((s) => !drop.has(s.type) && s.label)
					.map((s) => ({ slug: s.type, label: s.label }))
			};
		}
		if (initiative) {
			const selected = actor.system?.initiative?.statistic ?? "perception";
			const options = [
				{ value: "perception", label: game.i18n.localize("PF2E.PerceptionLabel") },
				...Object.values(actor.skills ?? {}).map((s) => ({ value: s.slug, label: game.i18n.localize(s.label) }))
			]
				.sort((a, b) => a.label.localeCompare(b.label, game.i18n.lang))
				.map((o) => ({ ...o, selected: o.value === selected }));
			const rolled = typeof actor.combatant?.initiative === "number";
			const editable = this._canWrite(actor);
			const enabled = editable && !!game.combat && !rolled;
			const reason = !editable ? null : !game.combat ? "NoActiveEncounter" : rolled ? "AlreadyRolled" : null;
			const check = initiative.statistic?.check;
			result.initiative = {
				mod: this._signed(initiative.mod),
				modifiersHtml: this._modifiersHtml(
					check?.modifiers ?? [],
					check?.label ?? game.i18n.localize("PF2E.InitiativeLabel")
				),
				options,
				disabled: !enabled,
				canWrite: editable,
				tooltip: reason
					? game.i18n.format(`PF2E.Encounter.${reason}`, { actor: actor.name })
					: game.i18n.localize("COMBAT.InitiativeRoll")
			};
		}
		return result;
	}

	static _signed(n) {
		const v = Math.round(Number(n) || 0);
		return v >= 0 ? `+${v}` : `${v}`;
	}

	/** Port of pf2e's (unexported) eventToRollParams for checks: shift flips the dialog setting, ctrl/cmd = secret. */
	static _rollParams(event) {
		const skip = !game.user.settings?.showCheckDialogs;
		const params = { skipDialog: event?.shiftKey ? !skip : skip };
		if (event?.ctrlKey || event?.metaKey) params.messageMode = game.user.isGM ? "gm" : "blind";
		return params;
	}

	/**
	 * Saving throws — port of the character sheet sidebar's `ul.saves`
	 * (partials/sidebar.hbs): label, proficiency rank, d20 (`roll-check` →
	 * `getStatistic(slug).roll`) + modifier with its breakdown tooltip, in the
	 * sheet's order. NPCs have no save ranks, so no pill there.
	 */
	static _savesOf(actor) {
		const isCharacter = actor.isOfType?.("character");
		return ["fortitude", "reflex", "will"]
			.map((slug) => {
				const stat = actor.saves?.[slug] ?? actor.getStatistic?.(slug);
				if (!stat) return null;
				const label = game.i18n.localize(stat.label ?? CONFIG.PF2E.saves?.[slug] ?? slug);
				const rank = isCharacter ? Math.clamp(Number(stat.rank) || 0, 0, 4) : null;
				return {
					slug,
					label,
					mod: this._signed(stat.mod ?? 0),
					rank,
					rankLabel: rank === null ? null : game.i18n.localize(`PF2E.ProficiencyLevel${rank}`),
					modifiersHtml: this._modifiersHtml(stat.check?.modifiers ?? stat.modifiers ?? [], label)
				};
			})
			.filter(Boolean);
	}

	/**
	 * Attribute check (Strength … Charisma) through pf2e's own exported check
	 * pipeline (the old attribute-roll sheet tool has been removed).
	 * pf2e has no attribute Statistic, so a CheckModifier is built from the
	 * prepared modifier, and `game.pf2e.Check.roll` makes the native card:
	 * same roll params as every hub roll (shift = check dialog, ctrl = secret).
	 */
	static async _rollAttribute(actor, event, slug) {
		const attr = actor?.system?.abilities?.[slug];
		const { Check, CheckModifier, Modifier } = game.pf2e ?? {};
		if (!attr || !Check || !CheckModifier || !Modifier) return null;
		const label = game.i18n.localize(attr.label ?? CONFIG.PF2E.abilities?.[slug] ?? slug);
		const modifier = new Modifier({ slug, label, modifier: Number(attr.mod) || 0, type: "ability", ability: slug });
		const check = new CheckModifier(`${slug}-check`, { modifiers: [] }, [modifier]);
		return Check.roll(check, {
			actor,
			type: "check",
			title: game.i18n.localize(`PF2E.AbilityCheck.${slug}`),
			domains: ["check", `${slug}-check`],
			...this._rollParams(event)
		});
	}

	static _rollSave(actor, event, slug) {
		return actor?.getStatistic?.(slug)?.roll(this._rollParams(event));
	}

	/** Sheet's roll-check for perception (data-secret → gm/blind). */
	static _rollPerception(actor, event, secret) {
		const params = this._rollParams(event);
		if (secret) params.messageMode = game.user.isGM ? "gm" : "blind";
		return actor?.getStatistic?.("perception")?.roll(params);
	}

	/** Sheet's roll-initiative. */
	static _rollInitiative(actor, event) {
		if (!actor?.initiative) return null;
		return actor.initiative.roll(this._rollParams(event));
	}

	/* Auto roll initiative (setting `autoRollInitiative`, players only) ---------- */

	/** Combatant ids whose auto roll is in flight (hooks fire several times per change). */
	static _autoInitBusy = new Set();

	/** Debounced: a new encounter fires createCombat + createCombatant(s) + updates at once. */
	static _scheduleAutoInitiative() {
		if (game.user.isGM) return;
		clearTimeout(this._autoInitTimer);
		this._autoInitTimer = setTimeout(() => {
			this._autoRollInitiative().catch((error) =>
				console.error(`${Manager.id} | party-hub auto initiative failed`, error)
			);
		}, 250);
	}

	/**
	 * Same condition that enables the hub's initiative d20: the assigned
	 * character is in the current encounter (`game.combat`, what pf2e's
	 * `actor.initiative.roll` uses) and has no initiative yet. Rolls with the
	 * character's chosen initiative statistic, dialog hidden (macro rule).
	 * Works whether or not the hub window is open. GM clients never roll.
	 */
	static async _autoRollInitiative() {
		if (game.user.isGM || !Manager.isEnabled(this.id) || !this._flagSetting("autoRollInitiative")) return;
		const combat = game.combat;
		if (!combat) return;
		const assigned = new Set(SIDES.map((side) => this._assignments()[side]).filter(Boolean));
		if (!assigned.size) return;
		for (const combatant of combat.combatants) {
			const actor = combatant.actor;
			if (!actor || !assigned.has(actor.id) || !actor.isOwner || !actor.initiative) continue;
			if (combatant.initiative !== null && combatant.initiative !== undefined) continue;
			if (this._autoInitBusy.has(combatant.id)) continue;
			this._autoInitBusy.add(combatant.id);
			try {
				console.log(`${Manager.id} | party-hub auto-rolling initiative for ${actor.name}`);
				// combatant passed explicitly (ActorInitiative#roll uses it when its actor
				// matches), so pf2e never searches/creates one itself.
				await actor.initiative.roll({ combatant, skipDialog: true });
			} finally {
				this._autoInitBusy.delete(combatant.id);
			}
		}
	}

	/* Auto roll recovery checks (setting `autoRecovery`, players only) ---------- */

	/** `<combatId>:<round>:<combatantId>` turns already handled (the hook can repeat). */
	static _recoveryDone = new Set();

	/**
	 * `combatTurnChange` fires on every client with `current` = the turn that
	 * starts. If that combatant is one of this player's assigned characters and
	 * is dying, Dying Automation rolls the recovery check or posts the Heroic
	 * Recovery card. Works with the hub closed. GM clients never roll.
	 */
	static async _autoRecovery(combat, current) {
		try {
			if (game.user.isGM || !Manager.isEnabled(this.id) || !this._flagSetting("autoRecovery")) return;
			if (!Manager.isEnabled(DyingAutomationTool.id) || !combat?.started) return;
			const combatant = combat.combatants?.get(current?.combatantId);
			const actor = combatant?.actor;
			// _isHubCharacter, not _isAssigned: the latter is false while the hub is closed.
			if (!actor || combatant.defeated || !actor.isOwner || !this._isHubCharacter(actor)) return;
			const key = `${combat.id}:${combat.round}:${combatant.id}`;
			if (this._recoveryDone.has(key)) return;
			this._recoveryDone.add(key);
			await DyingAutomationTool.startTurnRecovery(actor, combat, combatant);
		} catch (error) {
			console.error(`${Manager.id} | party-hub auto recovery check failed`, error);
		}
	}

	/* Auto roll saves (setting `autoSaves`, players only) ---------- */

	/** Ids of chat messages created during this session (old chat history never auto-rolls). */
	static _autoSaveFresh = new Set();

	/** `<messageId>:<tokenId>` saves already rolled (or found rolled) — never twice. */
	static _autoSaveDone = new Set();

	/** Message ids being worked on; a hook arriving meanwhile queues one more pass. */
	static _autoSaveBusy = new Set();
	static _autoSaveAgain = new Set();

	/** How long to wait for pf2e-toolbelt to draw the Target Helper rows. */
	static AUTO_SAVE_TIMEOUT_MS = 8000;

	/**
	 * `createChatMessage` / `updateChatMessage` (every client). Only messages
	 * created after this client loaded count, so the hook re-check on update
	 * covers targets set after posting (toolbelt's "set targets" button)
	 * without ever rolling for old chat history. GM clients never roll.
	 */
	static _queueAutoSaves(message, created) {
		try {
			if (game.user.isGM || !message?.id) return;
			if (created) this._autoSaveFresh.add(message.id);
			if (!this._autoSaveFresh.has(message.id)) return;
			if (!Manager.isEnabled(this.id) || !this._flagSetting("autoSaves")) return;
			if (!this._autoSaveTargets(message).length) return;
			if (this._autoSaveBusy.has(message.id)) {
				this._autoSaveAgain.add(message.id);
				return;
			}
			this._autoRollSaves(message).catch((error) =>
				console.error(`${Manager.id} | party-hub auto saves failed`, error)
			);
		} catch (error) {
			console.error(`${Manager.id} | party-hub auto saves failed`, error);
		}
	}

	/**
	 * Target tokens of the message's pf2e-toolbelt Target Helper data
	 * (`flags["pf2e-toolbelt"].targetHelper.targets` / `splashTargets`, token
	 * uuids) whose actor is one of this user's Party Hub characters (either
	 * side, the hub window may be closed), owned, and not handled yet. No
	 * Target Helper data (module off, card without targets) → none.
	 */
	static _autoSaveTargets(message) {
		const data = message.flags?.["pf2e-toolbelt"]?.targetHelper;
		if (!data) return [];
		const assignments = this._assignments();
		const assigned = new Set(SIDES.map((side) => assignments[side]).filter(Boolean));
		if (!assigned.size) return [];
		const uuids = [...(data.targets ?? []), ...(data.splashTargets ?? [])]
			.map((target) => (typeof target === "string" ? target : target?.uuid))
			.filter(Boolean);
		const tokens = [];
		for (const uuid of new Set(uuids)) {
			let token = null;
			try {
				token = fromUuidSync(uuid);
			} catch {
				continue;
			}
			const actor = token?.actor;
			if (!actor || !assigned.has(actor.id) || !actor.isOwner) continue;
			if (this._autoSaveDone.has(`${message.id}:${token.id}`)) continue;
			tokens.push(token);
		}
		return tokens;
	}

	/**
	 * Rolls through pf2e-toolbelt's own per-target dice link
	 * (`.target-row a[data-action="roll-save"]`, only drawn for an owner whose
	 * save isn't rolled yet), so the result lands in the row / message flags
	 * exactly like a manual click, Dice So Nice included. Rows carry no token
	 * id, so a row is matched by its `.name` text (owners always see the real
	 * name). The live chat element is used when there is one; otherwise the
	 * message is rendered off-screen (`renderHTML` fires the same render hook
	 * toolbelt draws its rows in). Dialog hidden (macro rule): toolbelt skips
	 * the dialog for a single target when `shiftKey` differs from the user's
	 * "show check dialogs" choice, so shift is sent exactly when that is on.
	 */
	static async _autoRollSaves(message) {
		const id = message.id;
		this._autoSaveBusy.add(id);
		try {
			const pending = new Map(this._autoSaveTargets(message).map((token) => [token.id, token]));
			const deadline = Date.now() + this.AUTO_SAVE_TIMEOUT_MS;
			const liveDeadline = Date.now() + 1500;
			let detached = null;
			while (pending.size && Date.now() < deadline) {
				let roots = [...document.querySelectorAll(`li.chat-message[data-message-id="${id}"]`)].filter(
					(el) => el.querySelector(".target-row")
				);
				if (!roots.length && detached) roots = [detached];
				if (!roots.length && !detached && Date.now() >= liveDeadline) {
					const fresh = game.messages.get(id) ?? message;
					detached = (await fresh.renderHTML?.()) ?? null;
					continue;
				}
				for (const [tokenId, token] of [...pending]) {
					const row = this._autoSaveRow(roots, token.name);
					if (!row) continue;
					pending.delete(tokenId);
					this._autoSaveDone.add(`${id}:${tokenId}`);
					const link = row.querySelector('a[data-action="roll-save"]');
					if (!link) continue; // already rolled (or no save for this target)
					console.log(`${Manager.id} | party-hub auto-rolling save for ${token.name}`);
					link.dispatchEvent(
						new MouseEvent("click", {
							bubbles: true,
							cancelable: true,
							shiftKey: !!game.user.settings?.showCheckDialogs
						})
					);
				}
				if (pending.size) await new Promise((resolve) => setTimeout(resolve, 150));
			}
			if (pending.size) {
				console.log(
					`${Manager.id} | party-hub auto saves: no Target Helper row found for ${[...pending.values()]
						.map((token) => token.name)
						.join(", ")}`
				);
			}
		} finally {
			this._autoSaveBusy.delete(id);
			if (this._autoSaveAgain.delete(id)) {
				const latest = game.messages.get(id);
				if (latest) this._queueAutoSaves(latest, false);
			}
		}
	}

	/** First Target Helper row named `name` in any of the message elements. */
	static _autoSaveRow(roots, name) {
		for (const root of roots) {
			for (const row of root.querySelectorAll(".target-row")) {
				if (row.querySelector(".target-header .name")?.textContent?.trim() === name) return row;
			}
		}
		return null;
	}

	/** Sheet's `system.initiative.statistic` select. */
	static async _setInitiativeStatistic(actor, value) {
		if (!actor || !this._canWrite(actor)) return this._render();
		await actor.update({ "system.initiative.statistic": value });
	}

	/** Shield HP input: absolute value or a "+5" / "-3" delta (sheet's data-allow-delta), clamped to 0..max. */
	static async _setShieldHp(actor, raw) {
		const shield = actor?.heldShield;
		const max = Number(actor?.system?.attributes?.shield?.hp?.max) || 0;
		if (!shield || !max || !this._canWrite(actor)) return this._render();
		const text = String(raw ?? "").trim();
		const current = Number(actor.system.attributes.shield.hp.value) || 0;
		const n = /^[+-]/.test(text) ? current + Number(text) : Number(text);
		if (!Number.isFinite(n)) return this._render();
		await shield.update({ "system.hp.value": Math.max(0, Math.min(max, Math.round(n))) });
	}

	static async _context() {
		const i18n = (key, data) => Manager.localize(`partyHub.${key}`, data);
		// System strings, so attack buttons read exactly like the sheet's.
		const labels = {
			strike: game.i18n.localize("PF2E.WeaponStrikeLabel"),
			damage: game.i18n.localize("PF2E.DamageLabel"),
			critical: game.i18n.localize("PF2E.CriticalDamageLabel"),
			noAmmo: game.i18n.localize("PF2E.NoAmmoLabel"),
			handsOccupied: game.i18n.localize("PF2E.Actor.Character.HandsOccupied"),
			doubleBarrel: game.i18n.localize("PF2E.TraitDoubleBarrel"),
			// Armor Class block (sheet sidebar strings)
			armorClass: game.i18n.localize("PF2E.ArmorClassLabel"),
			level: game.i18n.localize("PF2E.LevelLabel"),
			recoveryCheck: game.i18n.localize("PF2E.Check.Specific.Recovery"),
			dying: game.i18n.localize("PF2E.condition.dying.name"),
			wounded: game.i18n.localize("PF2E.condition.wounded.name"),
			rest: game.i18n.localize("PF2E.Actor.Character.Rest.Label"),
			// Inventory tab (sheet strings)
			openContainer: game.i18n.localize("PF2E.OpenItemTitle"),
			temporary: game.i18n.localize("PF2E.TemporaryItemToolTip"),
			qtyDecrease: game.i18n.localize("PF2E.Actor.Inventory.ItemQuantity.Decrease.Click"),
			qtyIncrease: game.i18n.localize("PF2E.Actor.Inventory.ItemQuantity.Increase.Click"),
			invested: game.i18n.localize("PF2E.InvestedLabel"),
			carryMenu: game.i18n.localize("PF2E.Actor.Inventory.CarryType.OpenMenu"),
			capacity: game.i18n.localize("PF2E.CapacityBarLabel"),
			bulk: game.i18n.localize("PF2E.Item.Physical.Bulk.Label"),
			encumbered: game.i18n.localize("PF2E.ConditionTypeEncumbered"),
			bulkMax: game.i18n.localize("PF2E.BulkMaxLabel"),
			quantity: game.i18n.localize("PF2E.QuantityLabel"),
			cast: game.i18n.localize("PF2E.Item.Spell.Cast.Verb"),
			draw: game.i18n.localize("PF2E.Actions.Interact.Draw.Title"),
			spellDc: game.i18n.localize("PF2E.Actor.Creature.Spellcasting.DC"),
			focusPool: game.i18n.localize("PF2E.Focus.Pool"),
			expendSpell: game.i18n.localize("PF2E.ExpendSpellTitle"),
			restoreSpell: game.i18n.localize("PF2E.RestoreSpellTitle"),
			spellUses: game.i18n.localize("PF2E.SpellUsesLabel"),
			spellDefense: game.i18n.localize("PF2E.Item.Spell.Defense.Label"),
			spellRange: game.i18n.localize("PF2E.TraitRange"),
			slotsRemaining: Manager.localize("partyHub.slotsRemaining"),
			slotsMax: Manager.localize("partyHub.slotsMax"),
			addCoins: game.i18n.localize("PF2E.AddCoinsTitle"),
			removeCoins: game.i18n.localize("PF2E.RemoveCoinsTitle"),
			requestTrade: game.i18n.localize("PF2E.TradeDialog.Request.MenuLabel"),
			createItem: Manager.localize("partyHub.createItem.title"),
			spellPreparation: game.i18n.localize("PF2E.ToggleSpellVisibilityTitle"),
			coreSkills: game.i18n.localize("PF2E.CoreSkillsHeader"),
			loreSkills: game.i18n.localize("PF2E.LoreSkillsHeader"),
			attackProficiencies: game.i18n.localize("PF2E.Actor.Character.Proficiency.Attack.Title"),
			defenseProficiencies: game.i18n.localize("PF2E.Actor.Character.Proficiency.Defense.Title"),
			spellsHeader: game.i18n.localize("PF2E.Item.Spell.Plural"),
			classDCs: game.i18n.localize("PF2E.Actor.Character.ClassDC.Plural"),
			add: game.i18n.localize("PF2E.AddShortLabel"),
			createSkill: game.i18n.localize("PF2E.CreateSkillTitle"),
			addCombatProficiency: game.i18n.localize("PF2E.AddCombatProficiency.Title"),
			deleteItem: game.i18n.localize("PF2E.DeleteItemTitle"),
			repairItem: game.i18n.localize("PF2E.RepairItemTitle"),
			editItem: game.i18n.localize("PF2E.EditItemTitle"),
			attributeModifiers: game.i18n.localize("PF2E.Actor.Creature.AttributeModifiers"),
			keyAttribute: game.i18n.localize("PF2E.Actor.Character.Attribute.Key"),
			browse: game.i18n.localize("PF2E.BrowseLabel"),
			createFeat: game.i18n.localize("PF2E.Actor.Character.CreateFeat"),
			feet: game.i18n.localize("PF2E.TravelSpeed.FeetAcronym"),
			perception: game.i18n.localize("PF2E.PerceptionLabel"),
			initiative: game.i18n.localize("PF2E.InitiativeLabel"),
			perceptionRoll: game.i18n.localize("PF2E.Check.Specific.Perception.Label"),
			perceptionSecret: game.i18n.localize("PF2E.Check.Specific.Perception.Secret"),
			modifiers: game.i18n.localize("PF2E.ModifiersTitle"),
			acShort: game.i18n.localize("PF2E.ArmorClassShortLabel"),
			shieldHp: game.i18n.localize("PF2E.Actor.Creature.Shield.HitPoints.Value"),
			shieldHpMax: game.i18n.localize("PF2E.Actor.Creature.Shield.HitPoints.Max"),
			shieldAcBonus: game.i18n.localize("PF2E.Actor.Creature.Shield.ACBonus"),
			hardness: game.i18n.localize("PF2E.Actor.Creature.Shield.Hardness.Label"),
			hardnessHint: game.i18n.localize("PF2E.Actor.Creature.Shield.Hardness.Hint"),
			btShort: game.i18n.localize("PF2E.Item.Physical.BrokenThreshold.ShortLabel"),
			btHint: game.i18n.localize("PF2E.Actor.Creature.Shield.BrokenThreshold"),
			broken: game.i18n.localize("PF2E.Item.Physical.Broken"),
			destroyed: game.i18n.localize("PF2E.Item.Physical.Destroyed")
		};
		if (this._view === "settings") {
			// Settings view only needs its own form data (columns aren't drawn).
			return { settingsView: true, settings: this._settingsContext(), i18n, labels };
		}
		// One character assigned (either side) → that character fills the whole
		// window; none → a single "Assign characters" panel instead of two.
		const all = await Promise.all(SIDES.map((side) => this._column(side)));
		const filled = all.filter((col) => !col.empty);
		const columns = filled.length ? filled : all.slice(0, 1);
		return { columns, single: columns.length === 1, i18n, labels };
	}

	/** Width last used for a layout ("single" | "double"), or null if never saved. */
	static _layoutWidth(layout) {
		let saved = {};
		try {
			saved = Manager.setting(this.id, "layoutWidths") ?? {};
		} catch {
			/* not registered yet */
		}
		const width = Number(saved[layout]);
		return Number.isFinite(width) && width >= 200 ? width : null;
	}

	/** Remember the width used for a layout (debounced, user setting). */
	static _rememberLayoutWidth(layout, width) {
		if (!layout || !Number.isFinite(width)) return;
		this._pendingLayoutWidths = { ...(this._pendingLayoutWidths ?? {}), [layout]: Math.round(width) };
		this._flushLayoutWidths ??= foundry.utils.debounce(() => {
			const pending = this._pendingLayoutWidths;
			this._pendingLayoutWidths = null;
			if (!pending) return;
			let saved = {};
			try {
				saved = Manager.setting(this.id, "layoutWidths") ?? {};
			} catch {
				return;
			}
			game.settings.set(Manager.id, `${this.id}.layoutWidths`, { ...saved, ...pending });
		}, 1000);
		this._flushLayoutWidths();
	}
}

class PartyHubWindow extends rememberWindowPosition(
	foundry.applications.api.HandlebarsApplicationMixin(foundry.applications.api.ApplicationV2)
) {
	static DEFAULT_OPTIONS = {
		id: "party-hub",
		// Root part: v14 discards the template's outer <section> and keeps only
		// its children (handlebars-application.mjs replaceChildren), so ALL CSS
		// scoping hangs off this frame class, never the template wrapper.
		classes: ["vibe-party-hub"],
		position: { width: 640, height: 520 },
		window: {
			icon: "fa-solid fa-users",
			resizable: true,
			minimizable: true
		}
	};

	static PARTS = {
		body: { template: `${MODULE_ROOT}/templates/party-hub.hbs`, root: true }
	};

	get title() {
		const base = Manager.localize("partyHub.title");
		if (PartyHubTool._view === "settings") return `${base} — ${Manager.localize("partyHub.settings.title")}`;
		return base;
	}

	_prepareContext() {
		return PartyHubTool._context();
	}

	/** Visible gear button in the title bar (header `controls` hide in the ⋮ menu). */
	async _onFirstRender(context, options) {
		await super._onFirstRender?.(context, options);
		const header = this.window?.header;
		if (!header || header.querySelector(".ph-assign-btn")) return;
		const button = document.createElement("button");
		button.type = "button";
		button.className = "header-control icon fa-solid fa-gear ph-assign-btn";
		button.dataset.tooltip = Manager.localize("partyHub.settings.title");
		button.setAttribute("aria-label", Manager.localize("partyHub.settings.title"));
		button.addEventListener("click", (event) => {
			event.stopPropagation();
			PartyHubTool._toggleSettings();
		});
		const close = this.window.close ?? header.querySelector('[data-action="close"]');
		header.insertBefore(button, close ?? null);
		// Detach / Attach button: global DetachButtonTool (every v2 window).
	}

	/**
	 * Remember each column's scroll position before the content is replaced:
	 * every live update re-renders the hub, which otherwise jumps the list
	 * back to the top (e.g. after editing a spell-slot number).
	 */
	async _preRender(context, options) {
		await super._preRender?.(context, options);
		this._scrollMemory = {};
		this.element?.querySelectorAll(".ph-column[data-side]").forEach((col) => {
			// .ph-scroll = the element that scrolls (.ph-sections, or the Inventory item list)
			const list = col.querySelector(".ph-scroll");
			if (list) this._scrollMemory[col.dataset.side] = list.scrollTop;
		});
		// A live re-render must not steal the inventory search box's focus mid-typing.
		const active = this.element?.ownerDocument?.activeElement;
		this._searchFocus = active?.matches?.("[data-ph-inv-search]") && this.element.contains(active)
			? { side: active.closest("[data-side]")?.dataset.side, start: active.selectionStart, end: active.selectionEnd }
			: null;
	}

	/**
	 * One character assigned → narrow window, two → wide, each back to the
	 * width last used for that layout (defaults 360 / 640). The first render
	 * keeps the remembered window size for two characters if no layout width
	 * was saved yet. A hub that is the primary app of its own detached browser
	 * window is left alone (the browser window sets its size).
	 */
	_applyLayoutWidth(context) {
		if (context?.settingsView) return;
		const layout = context?.single ? "single" : "double";
		if (this._layout === layout) return;
		const first = this._layout === undefined;
		this._layout = layout;
		if (this.window?.windowId && this.window.windowId === this.id) return;
		let width = PartyHubTool._layoutWidth(layout);
		if (width === null) {
			if (first && layout === "double") return;
			width = PartyHubTool.LAYOUT_WIDTH_DEFAULTS[layout];
		}
		if (Math.round(this.position?.width ?? 0) !== Math.round(width)) this.setPosition({ width });
	}

	/**
	 * One character with its tab area closed → the window shrinks to end right
	 * under the tab buttons (re-fitted on every render, so it also grows when the
	 * fixed part gets taller); opening the area, a second character, a column
	 * panel or the settings view gives back the height it had before. Skipped
	 * for a hub that is the primary app of its own detached browser window.
	 */
	_applyCollapsedHeight(context) {
		if (this.window?.windowId && this.window.windowId === this.id) return;
		const col = !context?.settingsView && context?.single ? context.columns?.[0] : null;
		const current = Number.isFinite(this.position?.height) ? this.position.height : this.element.offsetHeight;
		if (!col?.collapsed) {
			if (this._expandedHeight == null) return;
			const height = this._expandedHeight;
			this._expandedHeight = null;
			if (Math.round(current) !== Math.round(height)) this.setPosition({ height });
			return;
		}
		const column = this.element.querySelector(".ph-column[data-side]");
		const tabbar = column?.querySelector(".ph-tabbar");
		if (!tabbar) return;
		const style = getComputedStyle(column);
		const needed = tabbar.getBoundingClientRect().bottom + parseFloat(style.paddingBottom) + parseFloat(style.borderBottomWidth);
		const slack = column.getBoundingClientRect().bottom - needed;
		if (Math.abs(slack) < 1) return;
		this._expandedHeight ??= current;
		this.setPosition({ height: Math.ceil(current - slack) });
	}

	/** Closing while shrunk: remember the open-area height, not the small one. */
	_onClose(options) {
		if (this._expandedHeight != null && this.position) this.position.height = this._expandedHeight;
		this._expandedHeight = null;
		return super._onClose(options);
	}

	/** Manual resizes are remembered for the current layout. */
	_onPosition(position) {
		const result = super._onPosition(position);
		const detachedPrimary = this.window?.windowId && this.window.windowId === this.id;
		if (this.rendered && this._layout && !detachedPrimary) PartyHubTool._rememberLayoutWidth(this._layout, position?.width);
		return result;
	}

	_onRender(context, options) {
		const root = this.element;
		if (!root) return;
		this._applyLayoutWidth(context);
		this._applyCollapsedHeight(context);

		// Inventory search: restore the term (+ focus/caret) and filter BEFORE the
		// scroll restore below, so the remembered position fits the filtered list.
		root.querySelectorAll("[data-ph-inv-search]").forEach((input) => {
			const side = input.closest("[data-side]")?.dataset.side;
			const scroll = input.closest(".ph-sections")?.querySelector(".ph-inv-scroll");
			input.value = PartyHubTool._invSearch[side] ?? "";
			PartyHubTool._filterInventory(scroll, input.value);
			input.addEventListener("input", () => {
				PartyHubTool._invSearch[side] = input.value;
				PartyHubTool._filterInventory(scroll, input.value);
			});
			input.addEventListener("keydown", (event) => {
				if (event.key === "Enter") event.preventDefault();
			});
			const focus = this._searchFocus;
			if (focus && focus.side === side) {
				input.focus({ preventScroll: true });
				try {
					input.setSelectionRange(focus.start ?? input.value.length, focus.end ?? input.value.length);
				} catch {
					/* type=search may refuse selection ranges in some engines */
				}
			}
		});
		this._searchFocus = null;

		// Restore each column's scroll position (see _preRender).
		// A tab switch starts that column at the top (new content).
		root.querySelectorAll(".ph-column[data-side]").forEach((col) => {
			const side = col.dataset.side;
			const top = this._scrollMemory?.[side];
			const list = col.querySelector(".ph-scroll");
			if (list && top && !PartyHubTool._scrollReset[side]) list.scrollTop = top;
		});
		PartyHubTool._scrollReset = {};

		// IWR columns: capped height + slow auto-scroll when they overflow.
		root.querySelectorAll(".ph-iwr-tags").forEach((list) =>
			PartyHubTool._autoScroll(
				list,
				`${list.closest("[data-actor-id]")?.dataset.actorId}:${list.closest("[data-iwr]")?.dataset.iwr}`
			)
		);
		// Minimized IWRs: one line per kind, scrolls right and back left when too long.
		root.querySelectorAll(".ph-iwr-line-tags").forEach((list) =>
			PartyHubTool._autoScroll(
				list,
				`${list.closest("[data-actor-id]")?.dataset.actorId}:mini:${list.closest("[data-iwr]")?.dataset.iwr}`,
				"x"
			)
		);

		// Stylesheet delivery probe (see AGENTS.md: new stylesheets may not land).
		try {
			const sheets = [...document.styleSheets].filter((s) => s.href?.includes("party-hub.css"));
			const layout = root.querySelector(".ph-columns");
			console.log(
				`${Manager.id} | party-hub stylesheet sheets=${sheets.length} layout=${layout ? getComputedStyle(layout).display : "none"}`
			);
		} catch {
			/* probe only */
		}

		// Title + gear state follow the current view.
		const settingsView = PartyHubTool._view === "settings";
		const titleEl = this.window?.title;
		if (titleEl) titleEl.textContent = this.title;
		this.window?.header?.querySelector(".ph-assign-btn")?.classList.toggle("ph-active", settingsView);

		// Settings view (in-window form): Save / Back / Reset thresholds.
		const form = root.querySelector("form.ph-settings");
		if (form) {
			form.addEventListener("submit", (event) => {
				event.preventDefault();
				PartyHubTool._saveSettings(form);
			});
			form.querySelector("[data-ph-settings-save]")?.addEventListener("click", () => PartyHubTool._saveSettings(form));
			form.querySelector("[data-ph-settings-back]")?.addEventListener("click", () => PartyHubTool._setView("main"));
			// "Hide IWR box when empty" means nothing with Minimized IWRs (that mode
			// already hides empty kinds) → greyed out and disabled while it's ticked.
			const minimized = form.elements.minimizedIwr;
			const hideEmpty = form.elements.hideEmptyIwr;
			const syncIwrOptions = () => {
				if (!minimized || !hideEmpty) return;
				hideEmpty.disabled = minimized.checked;
				hideEmpty.closest(".form-group")?.classList.toggle("ph-disabled", minimized.checked);
			};
			minimized?.addEventListener("change", syncIwrOptions);
			syncIwrOptions();
			form.querySelector("[data-ph-hp-reset]")?.addEventListener("click", () => {
				const d = PartyHubTool.HP_THRESHOLD_DEFAULTS;
				form.elements.hpMid.value = d.mid;
				form.elements.hpLow.value = d.low;
				updatePreview();
			});
			// Live legend under the inputs: which % ranges get which color.
			const updatePreview = () => {
				const mid = Math.round(Number(form.elements.hpMid.value));
				const low = Math.round(Number(form.elements.hpLow.value));
				const ok = Number.isFinite(mid) && Number.isFinite(low) && low >= 0 && mid <= 100 && low < mid;
				const legend = form.querySelector(".ph-hp-legend");
				if (!legend) return;
				legend.classList.toggle("ph-invalid", !ok);
				if (!ok) return;
				legend.querySelector('[data-range="high"]').textContent = `> ${mid}%`;
				legend.querySelector('[data-range="mid"]').textContent = `${low + 1}–${mid}%`;
				legend.querySelector('[data-range="low"]').textContent = `≤ ${low}%`;
			};
			form.elements.hpMid?.addEventListener("input", updatePreview);
			form.elements.hpLow?.addEventListener("input", updatePreview);
			updatePreview();
			return;
		}

		root.querySelectorAll("input[data-ph-shield-hp]").forEach((input) => {
			const actor = game.actors.get(input.closest("[data-actor-id]")?.dataset.actorId);
			input.addEventListener("focus", () => input.select());
			input.addEventListener("change", () => PartyHubTool._setShieldHp(actor, input.value));
			input.addEventListener("keydown", (event) => {
				if (event.key === "Enter") {
					event.preventDefault();
					input.blur();
				}
			});
		});

		// Column panels (Rest / Coins) — only that column shows them.
		root.querySelectorAll("[data-ph-panel]").forEach((panelEl) => {
			const side = panelEl.closest("[data-side]")?.dataset.side;
			const draft = PartyHubTool._coinDrafts[side];
			panelEl.querySelector("[data-ph-rest-yes]")?.addEventListener("click", () => PartyHubTool._confirmRest(side));
			// Trade: keep the pick in the draft (live re-renders never reset it).
			panelEl.querySelector("select[data-ph-trade-target]")?.addEventListener("change", (event) => {
				(PartyHubTool._tradeDrafts ??= {})[side] = { target: event.currentTarget.value };
				PartyHubTool._renderNow();
			});
			panelEl.querySelector("[data-ph-trade-submit]")?.addEventListener("click", (event) => {
				event.preventDefault();
				PartyHubTool._requestTrade(side);
			});
			// Create Item: the type pick lives in the draft (no re-render needed).
			panelEl.querySelector("select[data-ph-create-type]")?.addEventListener("change", (event) => {
				(PartyHubTool._createDrafts ??= {})[side] = { type: event.currentTarget.value };
			});
			panelEl.querySelector("[data-ph-create-submit]")?.addEventListener("click", (event) => {
				event.preventDefault();
				PartyHubTool._createItem(side);
			});
			panelEl.querySelectorAll("[data-ph-panel-back]").forEach((el) =>
				el.addEventListener("click", () => PartyHubTool._setSidePanel(side, null))
			);
			panelEl.querySelectorAll("[data-ph-coin-mode]").forEach((el) =>
				el.addEventListener("click", () => {
					if (!draft || draft.mode === el.dataset.phCoinMode) return;
					draft.mode = el.dataset.phCoinMode;
					PartyHubTool._renderNow();
				})
			);
			// Keep typed values in the draft so live re-renders never wipe them.
			panelEl.querySelectorAll("input[data-ph-coin]").forEach((input) =>
				input.addEventListener("input", () => {
					if (draft) draft[input.dataset.phCoin] = input.value;
				})
			);
			panelEl.querySelectorAll("input[data-ph-coin-flag]").forEach((input) =>
				input.addEventListener("change", () => {
					if (draft) draft[input.dataset.phCoinFlag] = input.checked;
				})
			);
			// Explicit button + Enter key (no native form submission involved).
			const form = panelEl.querySelector("form.ph-coins-form");
			form?.addEventListener("submit", (event) => event.preventDefault());
			panelEl.querySelector("[data-ph-coins-submit]")?.addEventListener("click", (event) => {
				event.preventDefault();
				PartyHubTool._submitCoins(side);
			});
			// Enter does nothing here (user rule) — also blocks implicit form submission.
			panelEl.querySelectorAll("form.ph-coins-form input").forEach((input) =>
				input.addEventListener("keydown", (event) => {
					if (event.key === "Enter") event.preventDefault();
				})
			);
		});

		// Inventory "+" → that column's coins panel.
		root.querySelectorAll("[data-ph-coins-open]").forEach((btn) => {
			const side = btn.closest("[data-side]")?.dataset.side;
			btn.addEventListener("click", () => PartyHubTool._setSidePanel(side, "coins"));
		});

		// Skills tab — the sheet's Proficiencies tab controls.
		root.querySelectorAll("[data-ph-skills]").forEach((block) => {
			const actor = game.actors.get(block.closest("[data-actor-id]")?.dataset.actorId);
			if (!actor) return;
			const blurOnEnter = (input) =>
				input.addEventListener("keydown", (event) => {
					if (event.key === "Enter") {
						event.preventDefault();
						input.blur();
					}
				});
			// Attribute d20 / modifier → native attribute check (own code).
			block.querySelectorAll("[data-ph-attr-roll]").forEach((el) =>
				el.addEventListener("click", (event) => PartyHubTool._rollAttribute(actor, event, el.dataset.phAttrRoll))
			);
			// d20 / modifier → the sheet's roll-check.
			block.querySelectorAll("[data-ph-skill-roll]").forEach((el) =>
				el.addEventListener("click", (event) =>
					actor.getStatistic?.(el.dataset.phSkillRoll)?.roll(PartyHubTool._rollParams(event))
				)
			);
			// Core skill rank (sheet: system.skills.<key>.rank).
			block.querySelectorAll("select[data-ph-skill-rank]").forEach((select) =>
				select.addEventListener("change", () =>
					actor.update({ [`system.skills.${select.dataset.phSkillRank}.rank`]: Number(select.value) || 0 })
				)
			);
			// Lore item rank / name (sheet: item system.proficient.value / name).
			block.querySelectorAll("select[data-ph-lore-rank]").forEach((select) =>
				select.addEventListener("change", () =>
					actor.items.get(select.dataset.phLoreRank)?.update({ "system.proficient.value": Number(select.value) || 0 })
				)
			);
			block.querySelectorAll("input[data-ph-lore-name]").forEach((input) => {
				blurOnEnter(input);
				input.addEventListener("change", () => {
					const name = input.value.trim();
					if (name) actor.items.get(input.dataset.phLoreName)?.update({ name });
				});
			});
			// Custom attack proficiency rank (sheet: system.proficiencies.attacks.<key>.rank).
			block.querySelectorAll("select[data-ph-attack-rank]").forEach((select) =>
				select.addEventListener("change", () =>
					actor.update({ [`system.proficiencies.attacks.${select.dataset.phAttackRank}.rank`]: Number(select.value) || 0 })
				)
			);
			// Add / delete — the sheet's own handlers (they open the system dialogs).
			block.querySelector("[data-ph-lore-add]")?.addEventListener("click", () =>
				PartyHubTool._sheetAction(actor, "create-item", { targetData: { type: "lore" } })
			);
			block.querySelectorAll("[data-ph-lore-delete]").forEach((el) =>
				el.addEventListener("click", () =>
					PartyHubTool._sheetAction(actor, "delete-item", { holderData: { itemId: el.dataset.phLoreDelete } })
				)
			);
			block.querySelector("[data-ph-attack-add]")?.addEventListener("click", () =>
				PartyHubTool._sheetAction(actor, "add-attack-proficiency")
			);
			block.querySelectorAll("[data-ph-attack-delete]").forEach((el) =>
				el.addEventListener("click", () =>
					PartyHubTool._sheetAction(actor, "delete-attack-proficiency", { holderData: { slug: el.dataset.phAttackDelete } })
				)
			);
		});

		// Feats tab — the sheet's feat-slot controls (its own handlers via _sheetAction).
		root.querySelectorAll("[data-ph-feats]").forEach((block) => {
			const actor = game.actors.get(block.closest("[data-actor-id]")?.dataset.actorId);
			if (!actor) return;
			const featOf = (el) => actor.items.get(el.closest("[data-ph-feat]")?.dataset.phFeat);
			block.querySelectorAll("[data-ph-feat-chat]").forEach((el) =>
				el.addEventListener("click", (event) => featOf(el)?.toMessage(event))
			);
			block.querySelectorAll("[data-ph-feat-sheet], [data-ph-feat-edit]").forEach((el) =>
				el.addEventListener("click", () => featOf(el)?.sheet.render(true))
			);
			// Trash can → the sheet's delete-item (its confirm dialog; Shift skips it).
			block.querySelectorAll("[data-ph-feat-delete]").forEach((el) =>
				el.addEventListener("click", (event) => {
					const itemId = el.closest("[data-ph-feat]")?.dataset.phFeat;
					if (itemId) PartyHubTool._sheetAction(actor, "delete-item", { holderData: { itemId }, shiftKey: event.shiftKey });
				})
			);
			// Browse (section header or an empty slot) → the sheet's browse-feats:
			// Compendium Browser pre-filtered for that group/slot.
			block.querySelectorAll("[data-ph-feat-browse]").forEach((el) =>
				el.addEventListener("click", () => {
					const holderData = { groupId: el.closest("[data-group-id]")?.dataset.groupId ?? "" };
					const slotId = el.closest("[data-slot-id]")?.dataset.slotId;
					if (slotId) holderData.slotId = slotId;
					const targetData = el.dataset.level ? { level: el.dataset.level } : {};
					PartyHubTool._sheetAction(actor, "browse-feats", { holderData, targetData });
				})
			);
			block.querySelector("[data-ph-feat-create]")?.addEventListener("click", () =>
				PartyHubTool._sheetAction(actor, "create-feat")
			);
			block.querySelectorAll("input[data-ph-feat-limit]").forEach((input) => {
				input.addEventListener("keydown", (event) => {
					if (event.key === "Enter") {
						event.preventDefault();
						input.blur();
					}
				});
				input.addEventListener("change", () => PartyHubTool._setFeatLimit(actor, input.dataset.phFeatLimit, input.value));
			});
			// Own top-level feats are draggable (between slots, or onto other sheets).
			block.querySelectorAll("[data-ph-feat-drag]").forEach((line) =>
				line.addEventListener("dragstart", (event) => {
					event.stopPropagation();
					const item = featOf(line);
					if (!item || !event.dataTransfer) return;
					event.dataTransfer.setData("text/plain", JSON.stringify(item.toDragData()));
					event.dataTransfer.effectAllowed = "copyMove";
				})
			);
		});

		// Feats tab accepts dropped feats (compendium/sidebar → insert; own → move).
		root.querySelectorAll("[data-ph-feat-drop]").forEach((zone) => {
			const actor = game.actors.get(zone.closest("[data-actor-id]")?.dataset.actorId);
			if (!actor) return;
			const clear = () => {
				zone.classList.remove("ph-inv-drop-active");
				zone.querySelectorAll(".ph-drop-target").forEach((el) => el.classList.remove("ph-drop-target"));
			};
			zone.addEventListener("dragover", (event) => {
				event.preventDefault();
				zone.classList.add("ph-inv-drop-active");
				zone.querySelectorAll(".ph-drop-target").forEach((el) => el.classList.remove("ph-drop-target"));
				const target = event.target.closest?.("[data-slot-id]") ?? event.target.closest?.("[data-group-id]");
				target?.classList.add("ph-drop-target");
			});
			zone.addEventListener("dragleave", (event) => {
				if (!zone.contains(event.relatedTarget)) clear();
			});
			zone.addEventListener("drop", (event) => {
				event.preventDefault();
				// No stopPropagation: tools like Quick Insert close themselves on
				// the document-level `drop` (the sheet doesn't stop it either).
				clear();
				// dataTransfer is unreadable after this handler returns.
				const data = foundry.applications.ux.TextEditor.implementation.getDragEventData(event);
				PartyHubTool._dropFeat(actor, event, data);
			});
		});

		// Inventory tab accepts dropped items (sidebar, compendium, other actors).
		root.querySelectorAll("[data-ph-inv-drop]").forEach((zone) => {
			const actor = game.actors.get(zone.closest("[data-actor-id]")?.dataset.actorId);
			if (!actor) return;
			zone.addEventListener("dragover", (event) => {
				event.preventDefault();
				zone.classList.add("ph-inv-drop-active");
				zone.querySelectorAll(".ph-inv-container.ph-drop-target").forEach((el) => el.classList.remove("ph-drop-target"));
				event.target.closest?.("[data-is-container]")?.classList.add("ph-drop-target");
			});
			zone.addEventListener("dragleave", (event) => {
				if (zone.contains(event.relatedTarget)) return;
				zone.classList.remove("ph-inv-drop-active");
				zone.querySelectorAll(".ph-drop-target").forEach((el) => el.classList.remove("ph-drop-target"));
			});
			zone.addEventListener("drop", (event) => {
				event.preventDefault();
				// No stopPropagation: Quick Insert closes itself on the
				// document-level `drop` (real report — it stayed open over the hub).
				zone.classList.remove("ph-inv-drop-active");
				zone.querySelectorAll(".ph-drop-target").forEach((el) => el.classList.remove("ph-drop-target"));
				// Read the drag data and the container under the cursor NOW:
				// dataTransfer is unreadable after this handler returns, and a
				// live re-render may replace the rows meanwhile.
				const data = foundry.applications.ux.TextEditor.implementation.getDragEventData(event);
				const containerId = event.target.closest?.("[data-is-container]")?.dataset.itemId ?? null;
				PartyHubTool._dropIntoInventory(actor, event, data, containerId);
			});
			// Own rows are draggable: into a backpack, out of it, or onto other sheets.
			zone.querySelectorAll("[data-ph-inv-drag]").forEach((line) => {
				line.addEventListener("dragstart", (event) => {
					event.stopPropagation();
					const item = actor.items.get(line.closest("[data-ph-inv-item]")?.dataset.phInvItem);
					if (!item || !event.dataTransfer) return;
					event.dataTransfer.setData("text/plain", JSON.stringify(item.toDragData()));
					event.dataTransfer.effectAllowed = "copyMove";
				});
			});
		});

		// Inventory "Request Trade" → that column's trade panel.
		root.querySelectorAll("[data-ph-trade-open]").forEach((btn) => {
			const side = btn.closest("[data-side]")?.dataset.side;
			btn.addEventListener("click", () => PartyHubTool._setSidePanel(side, "trade"));
		});

		// Inventory "Create Item" → that column's create panel.
		root.querySelectorAll("[data-ph-create-open]").forEach((btn) => {
			const side = btn.closest("[data-side]")?.dataset.side;
			btn.addEventListener("click", () => PartyHubTool._setSidePanel(side, "create"));
		});

		// Per-column tab buttons (Actions | Inventory).
		root.querySelectorAll("[data-ph-tab]").forEach((btn) => {
			const side = btn.closest("[data-side]")?.dataset.side;
			btn.addEventListener("click", () => PartyHubTool._setTab(side, btn.dataset.phTab));
		});

		// Spells sub-tabs (Known Spells | Rituals | Activations).
		// Activations rows (carried wands / scrolls): chat, item sheet, Cast (= item Use), Draw.
		root.querySelectorAll("[data-ph-activation]").forEach((rowEl) => {
			const actor = game.actors.get(rowEl.closest("[data-actor-id]")?.dataset.actorId);
			const itemId = rowEl.dataset.phActivation;
			const item = () => actor?.items.get(itemId);
			rowEl.querySelector("[data-ph-activation-chat]")?.addEventListener("click", (event) => item()?.toMessage(event));
			// Name → expand the spell's details; the box's pop-out icon opens the scroll/wand sheet.
			const embedded = () => {
				try {
					return item()?.embeddedSpell ?? null;
				} catch {
					return null;
				}
			};
			PartyHubTool._wireSpellRowDesc(rowEl, embedded, null, () => item(), () => item());
			rowEl.querySelector("[data-ph-activation-draw]")?.addEventListener("click", () => PartyHubTool._drawItem(actor, itemId));
			rowEl.querySelector("[data-ph-activation-use]")?.addEventListener("click", async (event) => {
				const btn = event.currentTarget;
				if (btn.disabled) return;
				btn.disabled = true;
				try {
					await PartyHubTool._useActivation(actor, itemId);
				} finally {
					btn.disabled = false;
				}
			});
		});

		root.querySelectorAll("[data-ph-spell-tab]").forEach((btn) => {
			const side = btn.closest("[data-side]")?.dataset.side;
			btn.addEventListener("click", () => PartyHubTool._setSpellTab(side, btn.dataset.phSpellTab));
		});

		// Inventory rows — the sheet's item-line controls.
		root.querySelectorAll("[data-ph-inv-item]").forEach((rowEl) => {
			const actor = game.actors.get(rowEl.closest("[data-actor-id]")?.dataset.actorId);
			const itemId = rowEl.dataset.phInvItem;
			const item = () => actor?.items.get(itemId);
			const own = (sel) => [...rowEl.querySelectorAll(sel)].filter((el) => el.closest("[data-ph-inv-item]") === rowEl);
			own("[data-ph-inv-chat]").forEach((el) => el.addEventListener("click", (event) => item()?.toMessage(event)));
			own("[data-ph-inv-sheet]").forEach((el) => el.addEventListener("click", () => item()?.sheet.render(true)));
			// Hammer → the sheet's repair-item: pf2e's Repair action for this item.
			// Unlike the sheet (which leaves the roller to the selected token /
			// assigned character), the hub passes this column's character.
			own("[data-ph-inv-repair]").forEach((el) =>
				el.addEventListener("click", (event) => {
					const target = item();
					if (target) game.pf2e.actions.repair({ event, item: target, actors: [actor] });
				})
			);
			// Trash can → the sheet's own delete-item (its confirm dialog; Shift skips it).
			own("[data-ph-inv-delete]").forEach((el) =>
				el.addEventListener("click", (event) => {
					if (!item()) return;
					PartyHubTool._sheetAction(actor, "delete-item", { holderData: { itemId }, shiftKey: event.shiftKey });
				})
			);
			own("[data-ph-qty]").forEach((el) =>
				el.addEventListener("click", (event) =>
					PartyHubTool._adjustQuantity(actor, itemId, el.dataset.phQty === "dec" ? -1 : 1, event)
				)
			);
			own("[data-ph-carry]").forEach((el) =>
				el.addEventListener("click", (event) => {
					event.stopPropagation();
					PartyHubTool._openCarryMenu(actor, itemId, el);
				})
			);
			own("[data-ph-invest]").forEach((el) =>
				el.addEventListener("click", () => PartyHubTool._canWrite(actor) && actor.toggleInvested(itemId))
			);
			own("[data-ph-container]").forEach((el) =>
				el.addEventListener("click", () => PartyHubTool._toggleContainer(actor, itemId))
			);
			own("[data-ph-consume]").forEach((el) =>
				el.addEventListener("click", async () => {
					const it = item();
					if (!it?.isOfType?.("consumable") || !PartyHubTool._canWrite(actor) || el.disabled) return;
					el.disabled = true;
					try {
						await it.consume();
					} finally {
						el.disabled = false;
					}
				})
			);
		});

		// Spells tab — the sheet's spellcasting controls.
		root.querySelectorAll("[data-ph-spell-entry]").forEach((entryEl) => {
			const actor = game.actors.get(entryEl.closest("[data-actor-id]")?.dataset.actorId);
			const entryId = entryEl.dataset.phSpellEntry;
			entryEl.querySelector("[data-ph-spell-attack]")?.addEventListener("click", (event) => {
				const slug = event.currentTarget.dataset.phSpellAttack;
				actor?.getStatistic?.(slug)?.roll(PartyHubTool._rollParams(event));
			});
			entryEl.querySelector("[data-ph-spell-prepare]")?.addEventListener("click", () =>
				PartyHubTool._openSpellPreparation(actor, entryId)
			);
			// Prepared slots (filled and empty) accept spells dragged from the
			// Spell Preparation window — the sheet's drop-on-slot behavior.
			entryEl.querySelectorAll("[data-ph-slot-drop]").forEach((slotEl) => {
				slotEl.addEventListener("dragover", (event) => {
					event.preventDefault();
					if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
					slotEl.classList.add("ph-drop-target");
				});
				slotEl.addEventListener("dragleave", (event) => {
					if (!slotEl.contains(event.relatedTarget)) slotEl.classList.remove("ph-drop-target");
				});
				slotEl.addEventListener("drop", (event) => {
					event.preventDefault();
					// Let it bubble (Quick Insert closes on the document-level drop).
					slotEl.classList.remove("ph-drop-target");
					PartyHubTool._dropSpellOnSlot(actor, entryId, slotEl.dataset.groupId, slotEl.dataset.slotId, event);
				});
			});
			entryEl.querySelector("[data-ph-focus]")?.addEventListener("click", () => PartyHubTool._adjustResource(actor, "focus", 1));
			entryEl.querySelector("[data-ph-focus]")?.addEventListener("contextmenu", (event) => {
				event.preventDefault();
				PartyHubTool._adjustResource(actor, "focus", -1);
			});
			entryEl.querySelectorAll("input[data-ph-slot]").forEach((input) => {
				input.addEventListener("focus", () => input.select());
				input.addEventListener("change", () =>
					PartyHubTool._setSlot(actor, entryId, input.dataset.phSlot, input.dataset.field, input.value)
				);
				input.addEventListener("keydown", (event) => {
					if (event.key === "Enter") {
						event.preventDefault();
						input.blur();
					}
				});
			});
			entryEl.querySelectorAll("[data-ph-spell]").forEach((rowEl) => {
				const { phSpell: spellId, castRank, slotId, groupId } = rowEl.dataset;
				rowEl.querySelector("[data-ph-spell-chat]")?.addEventListener("click", (event) =>
					PartyHubTool._spellToChat(actor, spellId, castRank, event, entryId)
				);
				// Name → expand the details under the row; the box's pop-out icon opens
				// the sheet (activation spells live on their scroll/wand/staff → that item's sheet).
				PartyHubTool._wireSpellRowDesc(rowEl, () => PartyHubTool._spellOf(actor, entryId, spellId), castRank, (spell) => spell?.parentItem ?? spell);
				rowEl.querySelector("[data-ph-draw]")?.addEventListener("click", () =>
					PartyHubTool._drawItem(actor, rowEl.querySelector("[data-ph-draw]").dataset.phDraw)
				);
				rowEl.querySelector("[data-ph-cast]")?.addEventListener("click", async (event) => {
					const btn = event.currentTarget;
					if (btn.disabled) return;
					btn.disabled = true;
					try {
						await PartyHubTool._castSpell(actor, entryId, spellId, castRank, slotId);
					} finally {
						btn.disabled = false;
					}
				});
				rowEl.querySelector("[data-ph-expend]")?.addEventListener("click", () =>
					PartyHubTool._toggleSlotExpended(actor, entryId, groupId, slotId, rowEl.dataset.expended === "true")
				);
				const usesInput = rowEl.querySelector("input[data-ph-innate-uses]");
				if (usesInput) {
					usesInput.addEventListener("focus", () => usesInput.select());
					usesInput.addEventListener("change", () => PartyHubTool._setInnateUses(actor, spellId, usesInput.value));
					usesInput.addEventListener("keydown", (event) => {
						if (event.key === "Enter") {
							event.preventDefault();
							usesInput.blur();
						}
					});
				}
			});
		});

		// Recovery row: recovery check, Dying/Wounded pips, Rest view, dailies.
		root.querySelectorAll("[data-ph-recovery-row]").forEach((rowEl) => {
			const actor = game.actors.get(rowEl.closest("[data-actor-id]")?.dataset.actorId);
			rowEl.querySelector("[data-ph-recovery-check]")?.addEventListener("click", (event) => {
				if (event.currentTarget.classList.contains("disabled")) return;
				PartyHubTool._rollRecovery(actor, event);
			});
			rowEl.querySelectorAll("[data-ph-condition]").forEach((el) => {
				const slug = el.dataset.phCondition;
				el.addEventListener("click", () => PartyHubTool._adjustCondition(actor, slug, 1));
				el.addEventListener("contextmenu", (event) => {
					event.preventDefault();
					PartyHubTool._adjustCondition(actor, slug, -1);
				});
			});
			const side = rowEl.closest("[data-side]")?.dataset.side;
			rowEl.querySelector("[data-ph-rest]")?.addEventListener("click", () => PartyHubTool._openRestView(actor, side));
			rowEl.querySelector("[data-ph-dailies]")?.addEventListener("click", (event) => {
				if (event.currentTarget.classList.contains("disabled")) return;
				PartyHubTool._openDailies(actor);
			});
		});

		// Hero points pips (click +1, right-click −1) and XP input (sheet header).
		root.querySelectorAll("[data-ph-resource]").forEach((el) => {
			const actor = game.actors.get(el.closest("[data-actor-id]")?.dataset.actorId);
			const slug = el.dataset.phResource;
			el.addEventListener("click", () => PartyHubTool._adjustResource(actor, slug, 1));
			el.addEventListener("contextmenu", (event) => {
				event.preventDefault();
				PartyHubTool._adjustResource(actor, slug, -1);
			});
		});
		root.querySelectorAll("input[data-ph-hp]").forEach((input) => {
			const actor = game.actors.get(input.closest("[data-actor-id]")?.dataset.actorId);
			input.addEventListener("focus", () => input.select());
			input.addEventListener("change", () => PartyHubTool._setHp(actor, input.dataset.phHp, input.value));
			input.addEventListener("keydown", (event) => {
				if (event.key === "Enter") {
					event.preventDefault();
					input.blur();
				}
			});
		});
		root.querySelectorAll("input[data-ph-xp]").forEach((input) => {
			const actor = game.actors.get(input.closest("[data-actor-id]")?.dataset.actorId);
			input.addEventListener("focus", () => input.select());
			input.addEventListener("change", () => PartyHubTool._setXp(actor, input.value));
			input.addEventListener("keydown", (event) => {
				if (event.key === "Enter") {
					event.preventDefault();
					input.blur();
				}
			});
		});

		// Perception + Initiative (sheet sidebar calls).
		root.querySelectorAll("[data-ph-awareness]").forEach((block) => {
			const actor = game.actors.get(block.closest("[data-actor-id]")?.dataset.actorId);
			block.querySelectorAll("[data-ph-perception]").forEach((el) =>
				el.addEventListener("click", (event) =>
					PartyHubTool._rollPerception(actor, event, el.dataset.phPerception === "secret")
				)
			);
			block.querySelector("[data-ph-initiative]")?.addEventListener("click", (event) => {
				if (event.currentTarget.classList.contains("disabled")) return;
				PartyHubTool._rollInitiative(actor, event);
			});
			block.querySelector("select[data-ph-initiative-stat]")?.addEventListener("change", (event) =>
				PartyHubTool._setInitiativeStatistic(actor, event.currentTarget.value)
			);
		});

		// Saving throws: d20 = the sheet's roll-check for that save.
		root.querySelectorAll("[data-ph-save-roll]").forEach((el) => {
			const actor = game.actors.get(el.closest("[data-actor-id]")?.dataset.actorId);
			el.addEventListener("click", (event) => PartyHubTool._rollSave(actor, event, el.dataset.phSaveRoll));
		});

		// Speeds: Swim / Climb d20 = the sheet's use-action.
		root.querySelectorAll("[data-ph-speed-action]").forEach((el) =>
			el.addEventListener("click", (event) => {
				const actor = game.actors.get(el.closest("[data-actor-id]")?.dataset.actorId);
				PartyHubTool._useSpeedAction(actor, el.dataset.phSpeedAction, event);
			})
		);

		root.querySelectorAll("[data-ph-assign]").forEach((el) =>
			el.addEventListener("click", () => PartyHubTool._setView("settings"))
		);

		// Roll-option toggles: the sheet's `ul[data-option-toggles]` change
		// listener — checkbox state + selected suboption → toggleRollOption.
		root.querySelectorAll("[data-ph-toggle]").forEach((row) => {
			row.addEventListener("change", () => {
				const actor = game.actors.get(row.closest("[data-actor-id]")?.dataset.actorId);
				const checkbox = row.querySelector("input[type=checkbox]");
				const select = row.querySelector("select");
				const { domain, option, itemId } = row.dataset;
				if (!actor || !checkbox || !domain || !option) return;
				actor.toggleRollOption(domain, option, itemId || null, checkbox.checked, select?.value ?? null);
			});
		});

		// Attacks: each control re-resolves the LIVE strike from
		// actor.system.actions and calls exactly what the sheet calls.
		root.querySelectorAll("[data-ph-strike]").forEach((row) => {
			const actor = game.actors.get(row.closest("[data-actor-id]")?.dataset.actorId);
			const index = row.dataset.phStrike;
			const itemId = row.dataset.itemId || null;
			if (!actor) return;
			const main = (opts = {}) => PartyHubTool._resolveStrike(actor, index, null, { itemId, ...opts });
			const strikeFor = (el, opts = {}) =>
				PartyHubTool._resolveStrike(actor, index, el.closest("[data-alt-index]")?.dataset.altIndex ?? null, { itemId, ...opts });
			const warn = (error) => console.warn(`${Manager.id} | party-hub strike control failed`, error);

			row.querySelector("[data-ph-sheet]")?.addEventListener("click", () =>
				PartyHubTool._strikeSheetItem(actor, main())?.sheet.render(true)
			);
			row.querySelector("[data-ph-strike-image]")?.addEventListener("click", (event) => {
				main({ requireReady: true })?.variants?.[0]?.roll({ event })?.catch?.(warn);
			});
			row.querySelectorAll("[data-ph-variant]").forEach((button) =>
				button.addEventListener("click", (event) => {
					strikeFor(button, { requireReady: true })?.variants?.[Number(button.dataset.phVariant)]?.roll({ event })?.catch?.(warn);
				})
			);
			row.querySelectorAll("[data-ph-damage]").forEach((button) => {
				const kind = button.dataset.phDamage === "critical" ? "critical" : "damage";
				button.addEventListener("click", (event) => strikeFor(button)?.[kind]?.({ event })?.catch?.(warn));
				// Formula tooltip, like the sheet — computed lazily on first hover
				// (the window re-renders often; no DamageContext per render).
				button.addEventListener(
					"pointerenter",
					() => {
						strikeFor(button)
							?.[kind]?.({ getFormula: true })
							?.then?.((formula) => {
								if (formula) button.dataset.tooltip = formula.toString();
							})
							?.catch?.(() => null);
					},
					{ once: true }
				);
			});
			row.querySelectorAll("[data-ph-weapon-trait]").forEach((button) =>
				button.addEventListener("click", () => {
					// Double-barrel always toggles the MAIN weapon (the sheet's button has no alt index).
					const strike = button.dataset.trait === "double-barrel" ? main() : strikeFor(button);
					PartyHubTool._toggleWeaponTrait(strike, button)?.catch?.(warn);
				})
			);
			row.querySelectorAll("button[data-ph-aux]").forEach((button) => {
				const select = button.querySelector("select");
				button.addEventListener("click", () => {
					const strike = main();
					strike?.auxiliaryActions?.at(Number(button.dataset.phAux))?.execute({ selection: select?.value ?? null })?.catch?.(warn);
				});
				// Picking an option in the inline select must not fire the button (sheet behavior).
				for (const type of ["change", "click", "dragenter", "input"]) {
					select?.addEventListener(type, (event) => event.stopImmediatePropagation());
				}
			});
			row.querySelector("select[data-ph-ammo]")?.addEventListener("change", (event) => {
				const item = main()?.item;
				const ammo = actor.items.get(event.currentTarget.value);
				item?.update({ system: { selectedAmmoId: ammo?.id ?? null } })?.catch?.(warn);
			});

			// Reload weapons: loaded rounds + inline ammo dropdown (sheet's ammo block / WeaponReloader).
			const weapon = () => PartyHubTool._reloadWeaponOf(actor, main());
			row.querySelectorAll("[data-ph-round]").forEach((roundRow) => {
				const roundId = roundRow.dataset.phRound;
				const roundName = roundRow.querySelector("[data-ph-round-sheet]");
				roundName?.addEventListener("click", () => PartyHubTool._toggleReloadDesc(roundName.dataset.descKey));
				const roundDesc = roundRow.querySelector("[data-ph-reload-desc]");
				if (roundDesc && roundName)
					PartyHubTool._fillReloadDesc(roundDesc, roundName.dataset.descKey, weapon()?.subitems?.get(roundId)).catch(warn);
				roundRow.querySelector("[data-ph-round-select]")?.addEventListener("click", () =>
					PartyHubTool._selectRound(actor, weapon(), roundId).catch(warn)
				);
				roundRow.querySelector("[data-ph-round-unload]")?.addEventListener("click", (event) =>
					PartyHubTool._unloadRound(actor, weapon(), roundId, event).catch(warn)
				);
				const qty = roundRow.querySelector("input[data-ph-round-qty]");
				qty?.addEventListener("keydown", (event) => {
					if (event.key === "Enter") {
						event.preventDefault();
						qty.blur();
					}
				});
				qty?.addEventListener("change", (event) => {
					event.stopPropagation();
					PartyHubTool._setRoundQuantity(actor, weapon(), roundId, qty.value).catch(warn);
				});
			});
			row.querySelector("[data-ph-reload-toggle]")?.addEventListener("click", () => {
				const item = weapon();
				if (item) PartyHubTool._toggleReload(actor, item.id);
			});
			// Keep the dropdown's own scroll across live re-renders (expanding a description re-renders).
			const reloadList = row.querySelector(".ph-reload-list");
			if (reloadList) {
				const scrollKey = `${actor.id}:${itemId}`;
				reloadList.scrollTop = PartyHubTool._reloadListScroll.get(scrollKey) ?? 0;
				reloadList.addEventListener("scroll", () => PartyHubTool._reloadListScroll.set(scrollKey, reloadList.scrollTop), {
					passive: true
				});
			}
			row.querySelectorAll("[data-ph-reload-ammo]").forEach((choice) => {
				const ammoId = choice.dataset.phReloadAmmo;
				const choiceName = choice.querySelector("[data-ph-reload-sheet]");
				choiceName?.addEventListener("click", () => PartyHubTool._toggleReloadDesc(choiceName.dataset.descKey));
				const choiceDesc = choice.querySelector("[data-ph-reload-desc]");
				if (choiceDesc && choiceName)
					PartyHubTool._fillReloadDesc(choiceDesc, choiceName.dataset.descKey, actor.items.get(ammoId)).catch(warn);
				choice.querySelectorAll("button[data-ph-reload-load]").forEach((button) =>
					button.addEventListener("click", async () => {
						if (button.disabled) return;
						button.disabled = true; // no double loads while the attach is in flight
						try {
							const strike = main();
							await PartyHubTool._reloadWeapon(
								actor,
								PartyHubTool._reloadWeaponOf(actor, strike),
								ammoId,
								button.dataset.phReloadLoad === "all",
								strike?.ammunition?.reloadGlyph ?? null
							);
						} catch (error) {
							warn(error);
						} finally {
							button.disabled = false;
						}
					})
				);
			});
		});

		// Custom Actions: weapon picker (session), MAP buttons / image = run the action.
		root.querySelectorAll("[data-ph-custom]").forEach((row) => {
			const actor = game.actors.get(row.closest("[data-actor-id]")?.dataset.actorId);
			const defId = row.dataset.phCustom;
			if (!actor) return;
			const warn = (error) => console.warn(`${Manager.id} | party-hub custom action failed`, error);
			row.querySelectorAll("[data-ph-custom-variant]").forEach((el) =>
				el.addEventListener("click", () => {
					if (el.matches("button") && el.disabled) return;
					PartyHubTool._useCustomAction(actor, defId, el.dataset.phCustomVariant).catch(warn);
				})
			);
			row.querySelector("select[data-ph-custom-weapon]")?.addEventListener("change", (event) => {
				PartyHubTool._customWeapons[`${actor.id}:${defId}`] = event.currentTarget.value;
				PartyHubTool._render();
			});
			row.querySelector("[data-ph-custom-toggle]")?.addEventListener("click", () => {
				const def = CUSTOM_ACTIONS.find((d) => d.id === defId);
				if (def) PartyHubTool._setCustomUsed(actor, def, !row.classList.contains("ph-used"))?.catch?.(warn);
			});
		});

		root.querySelectorAll("[data-ph-item]").forEach((row) => {
			const actor = game.actors.get(row.closest("[data-actor-id]")?.dataset.actorId);
			const item = actor?.items.get(row.dataset.phItem);
			if (!item) return;
			row.querySelector("[data-ph-sheet]")?.addEventListener("click", () => item.sheet.render(true));
			row.querySelector("[data-ph-chat]")?.addEventListener("click", (event) => {
				item.toMessage(event).catch?.((error) => console.warn(`${Manager.id} | party-hub chat failed`, error));
			});
			row.querySelector("[data-ph-use]")?.addEventListener("click", async (event) => {
				const button = event.currentTarget;
				if (button.disabled) return;
				button.disabled = true; // no double posts / double frequency decrements
				try {
					await PartyHubTool._useAction(actor, item.id, event);
				} finally {
					button.disabled = false;
				}
			});
			row.querySelector("[data-ph-frequency]")?.addEventListener("change", (event) =>
				PartyHubTool._setFrequency(actor, item.id, event.currentTarget.value)
			);
			row.querySelector("[data-ph-toggle]")?.addEventListener("click", () =>
				PartyHubTool._setUsed(actor, PartyHubTool._slugOf(item), row.dataset.used !== "true")
			);
		});
	}
}
