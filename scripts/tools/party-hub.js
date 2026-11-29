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
		}
	];

	static _window = null;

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
		try {
			if (this._window?.rendered) this._window.render({ focus: false })?.catch?.(() => null);
		} catch {
			/* window not open — nothing to refresh */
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

	static async _openAssignDialog() {
		const assigned = this._assignments();
		const actors = this._assignableActors();
		const esc = foundry.utils.escapeHTML ?? ((s) => s);
		const options = (side) =>
			[`<option value="">${esc(Manager.localize("partyHub.none"))}</option>`]
				.concat(
					actors.map(
						(a) => `<option value="${a.id}" ${assigned[side] === a.id ? "selected" : ""}>${esc(a.name)}</option>`
					)
				)
				.join("");
		const content = `
			<div class="ph-assign">
				<div class="form-group">
					<label>${esc(Manager.localize("partyHub.leftLabel"))}</label>
					<select name="left">${options("left")}</select>
				</div>
				<div class="form-group">
					<label>${esc(Manager.localize("partyHub.rightLabel"))}</label>
					<select name="right">${options("right")}</select>
				</div>
			</div>`;
		const result = await foundry.applications.api.DialogV2.wait({
			window: { title: Manager.localize("partyHub.assignTitle"), icon: "fa-solid fa-users-gear" },
			content,
			buttons: [
				{
					action: "save",
					label: Manager.localize("partyHub.save"),
					icon: "fa-solid fa-check",
					default: true,
					callback: (event, button) => ({
						left: button.form.elements.left.value || null,
						right: button.form.elements.right.value || null
					})
				},
				{ action: "cancel", label: Manager.localize("partyHub.cancel"), callback: () => false }
			],
			rejectClose: false
		}).catch(() => null);
		if (!result || typeof result !== "object") return;
		await game.settings.set(Manager.id, `${this.id}.assignments`, result);
		this._render();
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

	static _column(side) {
		const actor = this._assignedActor(side);
		if (!actor) return { side, empty: true };
		const hp = actor.system?.attributes?.hp ?? {};
		const value = Math.max(0, Number(hp.value) || 0);
		const max = Math.max(0, Number(hp.max) || 0);
		const temp = Math.max(0, Number(hp.temp) || 0);
		const pct = max > 0 ? Math.min(100, Math.round((value / max) * 100)) : 0;
		const tempPct = max > 0 ? Math.min(100, Math.round((temp / max) * 100)) : 0;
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
		const sections = SECTIONS.map(({ type, titleKey, emptyKey, icon }) => ({
			type,
			title: Manager.localize(`partyHub.${titleKey}`),
			emptyText: Manager.localize(`partyHub.${emptyKey}`),
			items: this._itemsOf(actor, type).map((item) => row(item, icon))
		}));
		return {
			side,
			empty: false,
			actorId: actor.id,
			name: actor.name,
			img: actor.img,
			hp: { value, max, temp, pct, tempPct },
			hpState: pct <= 25 ? "low" : pct <= 50 ? "mid" : "high",
			defense: this._defenseOf(actor),
			attacks: this._attacksOf(actor),
			sections,
			canWrite: this._canWrite(actor)
		};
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
		return {
			ac: ac.value ?? 0,
			acModifiersHtml: this._modifiersHtml(ac.modifiers ?? ac._modifiers ?? []),
			shield: hasShield
				? {
						hp: shield.hp.value ?? 0,
						max: shield.hp.max,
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
	static _modifiersHtml(modifiers) {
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
		return `<div class="ph-modifiers-tooltip"><h4>${esc(game.i18n.localize("PF2E.ArmorClassLabel"))}</h4><ul>${rows}</ul></div>`;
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

	static _context() {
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
		return { columns: SIDES.map((side) => this._column(side)), i18n, labels };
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
		return Manager.localize("partyHub.title");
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
		button.dataset.tooltip = Manager.localize("partyHub.assignTitle");
		button.setAttribute("aria-label", Manager.localize("partyHub.assignTitle"));
		button.addEventListener("click", (event) => {
			event.stopPropagation();
			PartyHubTool._openAssignDialog();
		});
		const close = this.window.close ?? header.querySelector('[data-action="close"]');
		header.insertBefore(button, close ?? null);
	}

	_onRender(context, options) {
		const root = this.element;
		if (!root) return;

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

		root.querySelectorAll("[data-ph-assign]").forEach((el) =>
			el.addEventListener("click", () => PartyHubTool._openAssignDialog())
		);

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
