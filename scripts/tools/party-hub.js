import { Manager } from "../core/manager.js";
import { rememberWindowPosition } from "../core/window-positions.js";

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
// Per-column tab buttons above the swappable content (header part stays fixed).
const TABS = [
	{ id: "actions", labelKey: "tabActions", icon: "fa-solid fa-hand-fist" },
	{ id: "inventory", labelKey: "tabInventory", icon: "fa-solid fa-sack" },
	// Only shown for real spellcasters (_hasSpells).
	{ id: "spells", labelKey: "tabSpells", icon: "fa-solid fa-wand-sparkles" },
	// The sheet's Proficiencies tab (characters only).
	{ id: "skills", labelKey: "tabSkills", icon: "fa-solid fa-list-check" }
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
		}
	];

	static HP_THRESHOLD_DEFAULTS = { mid: 50, low: 25 };

	static _window = null;

	/** Which view the hub window shows: "main" (columns) or "settings". */
	static _view = "main";

	/** Per-column panel shown in place of the column body: null | "rest" | "coins". */
	static _sidePanels = { left: null, right: null };

	/** Per-column coins-panel form state (survives live re-renders). */
	static _coinDrafts = { left: null, right: null };

	/** Double-submit guard per column while a coins update is in flight. */
	static _coinBusy = { left: false, right: false };

	/** Columns whose scroll should NOT be restored on the next render (tab switched). */
	static _scrollReset = {};

	/** Active tab per column (session only — every open starts on Actions). */
	static _tabs = { left: "actions", right: "actions" };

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
			this._sidePanels = { left: null, right: null };
			this._coinDrafts = { left: null, right: null };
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
			hpDefaults: this.HP_THRESHOLD_DEFAULTS
		};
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
	 * Reload-weapon magazine controls are NOT ported (pf2e's WeaponReloader
	 * isn't exported) — the row shows a "reload on sheet" hint instead.
	 */
	static _attacksOf(actor) {
		const strikes = Array.isArray(actor.system?.actions) ? actor.system.actions : [];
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
				needsReload: ready && !!ammo?.requiresReload,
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
		const isInventory = tab === "inventory";
		const isSpells = tab === "spells";
		const isSkills = tab === "skills";
		const isActions = tab === "actions";
		const sections = !isActions
			? []
			: SECTIONS.map(({ type, titleKey, emptyKey, icon }) => ({
					type,
					title: Manager.localize(`partyHub.${titleKey}`),
					emptyText: Manager.localize(`partyHub.${emptyKey}`),
					items: this._itemsOf(actor, type).map((item) => row(item, icon))
				}));
		return {
			tabs: available.map((t) => ({ id: t.id, label: Manager.localize(`partyHub.${t.labelKey}`), icon: t.icon, active: t.id === tab })),
			isInventory,
			isSpells,
			isSkills,
			proficiencies: isSkills ? this._proficienciesOf(actor) : null,
			inventory: isInventory ? this._inventoryOf(actor) : null,
			spells: isSpells ? await this._spellsOf(actor) : null,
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
			mobility: this._mobilityOf(actor),
			toggles: isActions ? this._togglesOf(actor, "actions") : isSpells ? this._togglesOf(actor, "spellcasting") : [],
			// Native trade needs an owned character/NPC on this side.
			canTrade: isInventory && this._canWrite(actor) && actor.isOfType("character", "npc"),
			attacks: isActions ? this._attacksOf(actor) : [],
			sections,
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

		return {
			canWrite,
			coreSkills,
			loreSkills,
			attacks: martial("attacks"),
			defenses: martial("defenses"),
			spellcasting,
			classDCs
		};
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
			(t) => (t.id !== "spells" || this._hasSpells(actor)) && (t.id !== "skills" || actor.isOfType("character"))
		);
	}

	static _tabOf(side, available = TABS) {
		const id = this._tabs[side];
		return available.some((t) => t.id === id) ? id : "actions";
	}

	static _setTab(side, id) {
		if (!SIDES.includes(side) || !TABS.some((t) => t.id === id) || this._tabs[side] === id) return;
		this._tabs[side] = id;
		this._scrollReset[side] = true;
		this._render();
	}

	/* -------------------------------------------- */
	/*  Spells tab (port of the sheet's tab)        */
	/* -------------------------------------------- */

	/**
	 * Real spellcasting collections only: prepared / spontaneous / innate /
	 * focus entries that hold at least one spell. Scroll/wand/staff
	 * "activations" (category "items") and rituals are left out (user rule
	 * for now) — so a Guardian with a scroll gets no Spells tab.
	 */
	static _spellCollections(actor) {
		const collections = actor?.spellcasting?.collections;
		if (!collections) return [];
		return [...collections.values()].filter((c) => {
			const category = c.entry?.category ?? c.entry?.system?.prepared?.value;
			return c.entry && !["items", "ritual"].includes(category) && c.size > 0;
		});
	}

	static _hasSpells(actor) {
		return this._spellCollections(actor).length > 0;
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
	static async _spellsOf(actor) {
		const collections = this._spellCollections(actor);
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
	 * a new one otherwise. Popped-out hub: the window is moved into it.
	 */
	static async _openSpellPreparation(actor, entryId) {
		const entry = actor?.items?.get(entryId);
		if (!entry?.isOfType?.("spellcastingEntry") || !entry.isPrepared || !this._canWrite(actor)) return;
		const appId = `spell-preparation-${entry.uuid}`;
		const hubDoc = this._window?.element?.ownerDocument;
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
		if (!hubDoc || hubDoc === document) return;
		const app = await this._waitForApp(appId);
		if (app) this._moveIntoDocument(app, hubDoc);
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
	static _spellToChat(actor, spellId, castRank, event) {
		const spell = actor?.items.get(spellId);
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
			contents:
				isContainer && !collapsed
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
		this._renderNow();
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
		const hubDoc = this._window?.element?.ownerDocument;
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
		// Popped-out hub: bring the trade window (opens once the partner
		// accepts, up to ~35 s) into the popout like the dailies window.
		if (!hubDoc || hubDoc === document) return;
		const app = await this._waitForApp("trade-dialog", 40000);
		if (app) this._moveIntoDocument(app, hubDoc);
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
	 * Open pf2e-dailies' Daily Preparations window. When the hub itself is
	 * popped out (its element lives in another window's document — the popout
	 * module adopts the node), move the dailies window into that popout, the
	 * same way the popout module moves dialogs (it can't recognize the dailies
	 * app: its class name is minified, so its "Dialog" name heuristic fails).
	 */
	static async _openDailies(actor) {
		const api = this._dailiesApi();
		if (!actor || !api?.canPrepareDailies?.(actor) || !actor.isOwner) return;
		const hubDoc = this._window?.element?.ownerDocument;
		await api.openDailiesInterface(actor);
		if (!hubDoc || hubDoc === document) return;
		const appId = `pf2e-dailies-interface-${actor.uuid}`;
		const app = await this._waitForApp(appId);
		if (app) this._moveIntoDocument(app, hubDoc);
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

	/**
	 * Move a rendered ApplicationV2 window into another (popout) document,
	 * centered — mirrors the popout module's moveDialog: adoptNode keeps the
	 * element's listeners, setPosition is neutralized while it lives there
	 * (core clamps positions to the MAIN window) and restored on close.
	 */
	static _moveIntoDocument(app, targetDoc) {
		const node = app.element;
		if (!node || node.ownerDocument === targetDoc) return;
		const adopted = targetDoc.adoptNode(node);
		Object.assign(adopted.style, {
			position: "fixed",
			top: "50%",
			left: "50%",
			transform: "translate(-50%, -50%)",
			zIndex: "1000",
			maxHeight: "95vh"
		});
		targetDoc.body.appendChild(adopted);
		const oldSetPosition = app.setPosition.bind(app);
		const oldClose = app.close.bind(app);
		app.setPosition = () => app.position;
		app.close = (...args) => {
			app.setPosition = oldSetPosition;
			app.close = oldClose;
			return oldClose(...args);
		};
		console.log(`${Manager.id} | party-hub moved ${app.id} into the popped-out hub window`);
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
	 * Slow back-and-forth auto-scroll for an overflowing list: wait, scroll
	 * down, wait at the bottom, scroll back up, repeat. Paused while hovered
	 * (manual wheel/scrollbar scrolling works then). The loop ends by itself
	 * once the element leaves the DOM, and uses the element's own window so
	 * it keeps running in a popout.
	 *
	 * Every hub re-render (button clicks, actor updates) replaces the list
	 * element, so the scroll position, direction and pause live in
	 * `_autoScrollState` under `key` (actor id + IWR kind) and the new element
	 * continues exactly where the old one was instead of restarting at the top.
	 */
	static _autoScrollState = new Map();

	static _autoScroll(el, key) {
		const SPEED = 14; // px per second
		const PAUSE = 1500; // ms at each end
		const frame = (fn) => (el.ownerDocument?.defaultView ?? window).requestAnimationFrame(fn);
		let state = key ? this._autoScrollState.get(key) : null;
		if (!state) {
			state = { pos: 0, dir: 1, pauseUntil: Date.now() + PAUSE };
			if (key) this._autoScrollState.set(key, state);
		}
		el.scrollTop = state.pos;
		let last = null;
		let hovered = el.matches(":hover");
		el.addEventListener("pointerenter", () => (hovered = true));
		el.addEventListener("pointerleave", () => {
			hovered = false;
			state.pos = el.scrollTop;
			last = null;
			state.pauseUntil = Date.now() + PAUSE;
		});
		el.addEventListener("scroll", () => {
			if (hovered) state.pos = el.scrollTop; // remember manual scrolling too
		});
		const step = () => {
			if (!el.isConnected) return;
			const now = Date.now();
			const max = el.scrollHeight - el.clientHeight;
			if (max <= 1 || hovered || now < state.pauseUntil) {
				last = null;
				return frame(step);
			}
			if (last !== null) {
				state.pos = Math.min(max, Math.max(0, state.pos + (state.dir * SPEED * (now - last)) / 1000));
				el.scrollTop = state.pos;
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
		return { columns: await Promise.all(SIDES.map((side) => this._column(side))), i18n, labels };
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
			const list = col.querySelector(".ph-sections");
			if (list) this._scrollMemory[col.dataset.side] = list.scrollTop;
		});
	}

	_onRender(context, options) {
		const root = this.element;
		if (!root) return;

		// Restore each column's scroll position (see _preRender).
		// A tab switch starts that column at the top (new content).
		root.querySelectorAll(".ph-column[data-side]").forEach((col) => {
			const side = col.dataset.side;
			const top = this._scrollMemory?.[side];
			const list = col.querySelector(".ph-sections");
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
				event.stopPropagation();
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

		// Per-column tab buttons (Actions | Inventory).
		root.querySelectorAll("[data-ph-tab]").forEach((btn) => {
			const side = btn.closest("[data-side]")?.dataset.side;
			btn.addEventListener("click", () => PartyHubTool._setTab(side, btn.dataset.phTab));
		});

		// Inventory rows — the sheet's item-line controls.
		root.querySelectorAll("[data-ph-inv-item]").forEach((rowEl) => {
			const actor = game.actors.get(rowEl.closest("[data-actor-id]")?.dataset.actorId);
			const itemId = rowEl.dataset.phInvItem;
			const item = () => actor?.items.get(itemId);
			const own = (sel) => [...rowEl.querySelectorAll(sel)].filter((el) => el.closest("[data-ph-inv-item]") === rowEl);
			own("[data-ph-inv-chat]").forEach((el) => el.addEventListener("click", (event) => item()?.toMessage(event)));
			own("[data-ph-inv-sheet]").forEach((el) => el.addEventListener("click", () => item()?.sheet.render(true)));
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
					event.stopPropagation();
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
					PartyHubTool._spellToChat(actor, spellId, castRank, event)
				);
				rowEl.querySelector("[data-ph-spell-sheet]")?.addEventListener("click", () =>
					actor?.items.get(spellId)?.sheet.render(true)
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
