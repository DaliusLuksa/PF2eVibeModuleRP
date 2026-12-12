import { Manager } from "../core/manager.js";
import { ActionTrackerTool } from "./action-tracker.js";

const SOCKET_EVENT = `module.${Manager.id}`;
const SOCKET_ACTION_BADGES = "sustainReminderBadges";
const SOCKET_ACTION_SUSTAIN = "sustainReminderSustain";
const SOCKET_ACTION_SUSTAIN_RESULT = "sustainReminderSustainResult";
const SUSTAIN_TIMEOUT_MS = 15000;
const SYSTEM_SPELLS_PACK = "pf2e.spells-srd";
const EFFECT_NAME_PREFIX = "Spell Effect: ";
/**
 * Fired on the active GM's client every time a caster Sustains a spell (via
 * the reminder's Sustain button). Payload: see `SustainReminderTool._gmSustain`.
 * Listen with `Hooks.on("pf2e-vibemodulerp.sustainSpell", (data) => ...)`.
 */
export const SUSTAIN_HOOK = `${Manager.id}.sustainSpell`;

/**
 * Reminds player characters to Sustain their active sustained spells.
 *
 * Detection is derived entirely from the pf2e system's own effect data, so
 * there is no manual bookkeeping: an effect with `system.duration.sustained`
 * that is not expired and carries `system.context.origin.actor` (the caster's
 * UUID - set when the effect is applied via a targeted cast or dragged from
 * the chat card) is one the caster must sustain. Because the effect's
 * presence IS the state, reminders stop automatically the moment the effect
 * is removed or expires.
 *
 * Only the GM can see other actors' embedded items, so the GM performs the
 * detection: it posts the chat message on turn changes and broadcasts the
 * badge state to all clients over the module socket (players cannot compute
 * it themselves).
 */
export class SustainReminderTool {
	static id = "sustain-reminder";
	static category = "sustain-reminder";
	static enabledDefault = true;

	static settings = [
		{ key: "chatMessage", type: Boolean, default: true, scope: "world" },
		{ key: "trackerBadge", type: Boolean, default: true, scope: "world" },
		{ key: "patchEffects", type: Boolean, default: true, scope: "world" },
		{ key: "removeFromDead", type: Boolean, default: true, scope: "world" },
		{ key: "expireUnsustained", type: Boolean, default: true, scope: "world" },
		{ key: "extraSpells", type: String, default: "", scope: "world", requiresReload: true }
	];

	/** Actor UUIDs of casters that currently have active sustained effects (all clients). */
	static _badgedCasters = new Set();
	static _lastBadgeKey = null;
	static _refreshTimer = null;
	static _interval = null;

	/** spell name -> whether its effects must carry the Sustained flag (lazily resolved). */
	static _spellCache = new Map();

	/** requestId -> { resolve, timer } for Sustain requests sent to the GM. */
	static _pendingSustains = new Map();

	static init() {
		const api = (game.modules.get(Manager.id).api ??= {});
		api.sustain = {
			hook: SUSTAIN_HOOK,
			trackRegion: (region, data) => this.trackRegion(region, data)
		};
	}

	static ready() {
		game.socket.on(SOCKET_EVENT, this._onSocketMessage.bind(this));
		Hooks.on("combatTurnChange", this._onCombatTurnChange.bind(this));
		Hooks.on("updateCombat", this._onCombatUpdate.bind(this));
		Hooks.on("renderCombatTracker", this._onRenderCombatTracker.bind(this));
		Hooks.on("createItem", this._onItemChanged.bind(this));
		Hooks.on("updateItem", this._onItemChanged.bind(this));
		Hooks.on("deleteItem", this._onItemChanged.bind(this));
		Hooks.on("deleteActor", this._onItemChanged.bind(this));
		Hooks.on("createItem", this._onCreateItem.bind(this));
		Hooks.on("renderChatMessageHTML", this._onRenderChatMessage.bind(this));
		Hooks.on("updateActor", this._onActorMaybeDead.bind(this));
		Hooks.on("createActiveEffect", this._onActiveEffectMaybeDead.bind(this));
		Hooks.on("createRegion", this._onCreateRegion.bind(this));
		Hooks.on("createRegion", this._onItemChanged.bind(this));
		Hooks.on("updateRegion", this._onItemChanged.bind(this));
		Hooks.on("deleteRegion", this._onItemChanged.bind(this));
		Hooks.on("pf2e.endTurn", this._onEndTurn.bind(this));
		this._refreshBadgeState();
		// Self-heal badges if a tracker render was missed or a socket race lost.
		this._interval = setInterval(() => {
			if (game.combat?.started) this._applyBadges();
		}, 5000);
		console.debug(`${Manager.id} | hooks installed`);
	}

	/* -------------------------------------------- */
	/*  Detection                                   */
	/* -------------------------------------------- */

	/** Every actor in the world, including token actors from all scenes. */
	static _allActors() {
		const seen = new Set();
		const actors = [];
		for (const scene of game.scenes) {
			for (const token of scene.tokens) {
				const actor = token.actor;
				if (actor && !seen.has(actor.uuid)) {
					seen.add(actor.uuid);
					actors.push(actor);
				}
			}
		}
		for (const actor of game.actors) {
			if (!seen.has(actor.uuid)) {
				seen.add(actor.uuid);
				actors.push(actor);
			}
		}
		return actors;
	}

	/** Living player-character caster for an origin actor UUID, or null. */
	static _livingPcCaster(originUuid) {
		if (!originUuid) return null;
		let resolved = null;
		try {
			resolved = fromUuidSync(originUuid);
		} catch {
			return null;
		}
		const caster = resolved?.actor ?? resolved;
		if (!caster?.isOfType?.("character") || caster.isDead) return null;
		return caster;
	}

	/**
	 * Map of caster actor UUID -> entries for everything a living player
	 * character currently has to Sustain:
	 *  - `kind: "effect"`: an active sustained effect on a (living) target,
	 *    linked to its caster by `system.context.origin.actor`;
	 *  - `kind: "region"`: a spell area on any scene carrying our `sustain`
	 *    region flag (stamped at creation, see `_onCreateRegion`/`trackRegion`).
	 * Entry shape: `{ kind, doc, spellName, name, img, target, maxRounds }`.
	 */
	static _activeSustained() {
		const byCaster = new Map();
		const push = (originUuid, entry) => {
			if (!byCaster.has(originUuid)) byCaster.set(originUuid, []);
			byCaster.get(originUuid).push(entry);
		};
		for (const target of this._allActors()) {
			// Effects on corpses are never listed: they are deleted on death
			// (see `_sweepDeadTarget`) and anything surviving is hidden here,
			// so the reminder and the tracker badge both ignore dead targets.
			if (this._isDead(target)) continue;
			for (const effect of target.items ?? []) {
				if (effect.type !== "effect") continue;
				const system = effect.system ?? {};
				if (!system.duration?.sustained || system.expired) continue;
				const originUuid = system.context?.origin?.actor;
				if (!this._livingPcCaster(originUuid)) continue;
				push(originUuid, {
					kind: "effect",
					doc: effect,
					spellName: this._spellNameFromEffect(effect.name) ?? effect.name,
					name: effect.name,
					img: effect.img ?? null,
					target,
					maxRounds: this._maxRounds(effect)
				});
			}
		}
		for (const scene of game.scenes ?? []) {
			for (const region of scene.regions ?? []) {
				const data = region.getFlag?.(Manager.id, "sustain");
				if (!data?.casterUuid || !data.spellName) continue;
				if (!this._livingPcCaster(data.casterUuid)) continue;
				push(data.casterUuid, {
					kind: "region",
					doc: region,
					spellName: data.spellName,
					name: data.spellName,
					img: data.img ?? null,
					target: null,
					maxRounds: Number.isFinite(data.maxRounds) ? data.maxRounds : null
				});
			}
		}
		return byCaster;
	}

	/* -------------------------------------------- */
	/*  Dead targets                              */
	/* -------------------------------------------- */

	/** True only for genuinely dead actors (Dead status) - not merely downed. */
	static _isDead(actor) {
		return !!actor?.isDead;
	}

	static _onActorMaybeDead(actor) {
		if (!game.user.isGM) return;
		if (!Manager.setting(this.id, "removeFromDead")) return;
		if (!this._isDead(actor)) return;
		this._sweepDeadTarget(actor);
	}

	static _onActiveEffectMaybeDead(effect) {
		if (!game.user.isGM) return;
		if (!Manager.setting(this.id, "removeFromDead")) return;
		const actor = effect?.parent ?? null;
		if (!actor || !this._isDead(actor)) return;
		this._sweepDeadTarget(actor);
	}

	/**
	 * Delete every caster-origin sustained effect off a dead target, so the
	 * spell stops lingering on the corpse. GM-only (universal ownership);
	 * idempotent - a sweep that finds nothing deletes nothing. The resulting
	 * `deleteItem` hooks refresh the tracker badge on their own.
	 */
	static async _sweepDeadTarget(target) {
		try {
			const ids = (target.items ?? [])
				.filter(
					(effect) =>
						effect.type === "effect" &&
						!!effect.system?.duration?.sustained &&
						!effect.system?.expired &&
						!!effect.system?.context?.origin?.actor
				)
				.map((effect) => effect.id);
			if (!ids.length) return;
			await target.deleteEmbeddedDocuments("Item", ids);
		} catch (error) {
			console.warn(`${Manager.id} | could not sweep sustained effects off dead "${target?.name}"`, error);
		}
	}

	/* -------------------------------------------- */
	/*  Chat reminder                               */
	/* -------------------------------------------- */

	static _onCombatTurnChange(combat, previous, current) {
		if (!Manager.setting(this.id, "chatMessage")) return;
		if (!game.user.isActiveGM) return;
		// v14: `previous`/`current` are CombatHistoryData state objects
		// ({ round, turn, combatantId, tokenId }), NOT Combatant documents.
		const combatant = combat?.combatants?.get(current?.combatantId ?? "") ?? null;
		const actor = combatant?.actor;
		if (!actor?.isOfType("character")) return;
		const entries = this._activeSustained().get(actor.uuid);
		if (!entries?.length) return;
		this._postReminder(actor, entries);
	}

	static _postReminder(actor, entries) {
		const items = entries
			.map((entry) => {
				const on = entry.target
					? ` ${Manager.localize("sustain.on", { target: entry.target.name })}`
					: entry.kind === "region"
					? ` ${Manager.localize("sustain.area")}`
					: "";
				const max = entry.maxRounds;
				const counter =
					max === null
						? ""
						: ` <span class="vibe-sustain-count">[${this._elapsedRounds(entry.doc) ?? "?"}/${max}]</span>`;
				return `<li>${this._escapeHtml(entry.name)}${this._escapeHtml(on)}${counter}</li>`;
			})
			.join("");
		// One Sustain button per distinct spell (multiple targets, its area and
		// save-degree variants of the same spell share a button). A click
		// records the Sustain on every matching effect/area (GM-side, see
		// `_gmSustain`), fires the sustain hook, and logs a 1-action tracker entry.
		const groups = new Map();
		for (const entry of entries) {
			if (!groups.has(entry.spellName)) groups.set(entry.spellName, { name: entry.spellName, img: entry.img });
		}
		const spells = [...groups.values()];
		const buttons = spells
			.map((spell, i) => {
				const label = Manager.localize("sustain.sustainButton", { spell: spell.name });
				return `<button type="button" data-vibe-sustain="${i}" data-tooltip="${this._escapeHtml(
					label
				)}"><i class="fa-solid fa-hand-holding"></i> ${this._escapeHtml(label)}</button>`;
			})
			.join("");
		const content = `<div class="vibe-sustain-reminder"><p><i class="fa-solid fa-hand-holding"></i> ${Manager.localize(
			"sustain.reminder",
			{ caster: actor.name }
		)}</p><ul>${items}</ul><div class="vibe-sustain-buttons">${buttons}</div></div>`;
		ChatMessage.create({
			content,
			speaker: { alias: "PF2e VibeModuleRP" },
			flags: { [Manager.id]: { sustain: { casterUuid: actor.uuid, spells } } }
		}).catch((error) =>
			console.warn(`${Manager.id} | could not post the sustain reminder`, error)
		);
	}

	/** Minimal HTML escape for spell names interpolated into the reminder card. */
	static _escapeHtml(value) {
		return String(value ?? "")
			.replace(/&/g, "&amp;")
			.replace(/</g, "&lt;")
			.replace(/>/g, "&gt;")
			.replace(/"/g, "&quot;")
			.replace(/'/g, "&#39;");
	}

	/**
	 * Attach Sustain-button handlers on our own reminder messages. The spell
	 * list comes from message flags (reload-safe); only the GM and owners of
	 * the caster actor may click, and each button disables after one click so
	 * a spell can't be double-counted in the same turn.
	 */
	static _onRenderChatMessage(message, html) {
		try {
			const data = message?.getFlag?.(Manager.id, "sustain") ?? null;
			if (!data?.casterUuid || !Array.isArray(data.spells) || !data.spells.length) return;
			const root = html instanceof HTMLElement ? html : html?.[0] ?? html;
			const buttons = root?.querySelectorAll?.("[data-vibe-sustain]") ?? [];
			if (!buttons.length) return;
			const caster = fromUuidSync(data.casterUuid) ?? null;
			const usable = !!caster && (game.user.isGM || !!caster.isOwner);
			for (const btn of buttons) {
				if (btn.dataset.vibeSustainBound) continue;
				btn.dataset.vibeSustainBound = "1";
				if (!usable) {
					btn.disabled = true;
					continue;
				}
				btn.addEventListener("click", async (event) => {
					event.preventDefault();
					if (btn.disabled) return;
					const spell = data.spells[Number(btn.dataset.vibeSustain)] ?? null;
					if (!spell?.name) return;
					const activeUuid = game.combat?.started ? game.combat?.combatant?.actor?.uuid ?? null : null;
					if (activeUuid !== data.casterUuid) {
						const name = caster?.name ?? data.casterUuid;
						ui.notifications.warn(Manager.localize("sustain.warnNotTurn", { caster: name }));
						return;
					}
					if (!game.user.isGM && !game.users.activeGM) {
						ui.notifications.warn(Manager.localize("sustain.warnNoGm"));
						return;
					}
					btn.disabled = true;
					const result = await this._requestSustain(data.casterUuid, spell.name);
					if (!result?.ok) {
						btn.disabled = false;
						ui.notifications.warn(Manager.localize("sustain.warnFailed", { spell: spell.name }));
						return;
					}
					btn.classList.add("vibe-sustained-done");
					// The Action Tracker entry is a bonus: Sustain is recorded on the
					// spell even when the tracker is off.
					const tracker = ActionTrackerTool._state ?? {};
					if (tracker.active && !tracker.disabled) {
						const label = Manager.localize("sustain.sustainEntry", { spell: spell.name });
						await ActionTrackerTool.logExternal(data.casterUuid, {
							name: label,
							cost: 1,
							icon: spell.img ? { img: spell.img } : { fa: "fa-hand-holding" }
						});
					}
				});
			}
		} catch (error) {
			console.warn(`${Manager.id} | sustain button wiring failed`, error);
		}
	}

	/* -------------------------------------------- */
	/*  Sustaining: record + event                  */
	/* -------------------------------------------- */

	/** `{combatId, round}` of the running combat, or null. */
	static _combatStamp(combat = game.combat) {
		if (!combat?.started || !Number.isFinite(combat.round)) return null;
		return { combatId: combat.id ?? null, round: combat.round };
	}

	static _sameStamp(a, b) {
		return !!a && !!b && a.combatId === b.combatId && a.round === b.round;
	}

	/**
	 * Record a Sustain for `spellName` by the caster: the GM does it directly,
	 * anyone else asks the active GM (most targets/areas are not theirs to
	 * write). Resolves `{ok, count, firstThisTurn}` or null on failure/timeout.
	 */
	static _requestSustain(casterUuid, spellName) {
		if (game.user.isGM) return this._gmSustain(casterUuid, spellName, game.user.id);
		const gm = game.users.activeGM;
		if (!gm) return Promise.resolve(null);
		return new Promise((resolve) => {
			const requestId = foundry.utils.randomID();
			const timer = setTimeout(() => {
				this._pendingSustains.delete(requestId);
				resolve(null);
			}, SUSTAIN_TIMEOUT_MS);
			this._pendingSustains.set(requestId, { resolve, timer });
			game.socket.emit(
				SOCKET_EVENT,
				{ action: SOCKET_ACTION_SUSTAIN, requestId, casterUuid, spellName },
				{ recipients: [gm.id] }
			);
		});
	}

	/**
	 * GM-only: stamp `flags.<module>.sustainedAt = {combatId, round}` on every
	 * active effect and area of that spell from that caster, then fire
	 * `SUSTAIN_HOOK` with:
	 * `{ caster, casterUuid, spellName, spell, effects, regions, targets,
	 *    combat, round, firstThisTurn, userId }`
	 * (`firstThisTurn` is false when the spell was already Sustained this
	 * round - e.g. Circle of Weakness only acts on the first Sustain per turn).
	 */
	static async _gmSustain(casterUuid, spellName, userId) {
		try {
			if (!game.user.isGM) return null;
			const combat = game.combat;
			const stamp = this._combatStamp(combat);
			if (!stamp) return null;
			const caster = this._livingPcCaster(casterUuid);
			if (!caster) return null;
			// Only the caster's own turn, and only by an owner of the caster.
			if (combat.combatant?.actor?.uuid !== casterUuid) return null;
			const user = game.users.get(userId);
			if (!user || (!user.isGM && !caster.testUserPermission(user, "OWNER"))) return null;
			const entries = (this._activeSustained().get(casterUuid) ?? []).filter(
				(entry) => entry.spellName === spellName
			);
			const firstThisTurn = !entries.some((entry) =>
				this._sameStamp(entry.doc.getFlag?.(Manager.id, "sustainedAt"), stamp)
			);
			await Promise.allSettled(
				entries.map((entry) => entry.doc.update({ [`flags.${Manager.id}.sustainedAt`]: stamp }))
			);
			const effects = entries.filter((e) => e.kind === "effect").map((e) => e.doc);
			const regions = entries.filter((e) => e.kind === "region").map((e) => e.doc);
			const spellUuid =
				regions.map((r) => r.getFlag(Manager.id, "sustain")?.spellUuid).find(Boolean) ??
				effects.map((e) => e.system?.context?.origin?.item).find(Boolean) ??
				null;
			let spell = null;
			try {
				spell = spellUuid ? fromUuidSync(spellUuid) : null;
			} catch {
				spell = null;
			}
			const payload = {
				caster,
				casterUuid,
				spellName,
				spell,
				effects,
				regions,
				targets: [...new Set(entries.map((e) => e.target).filter(Boolean))],
				combat,
				round: stamp.round,
				firstThisTurn,
				userId
			};
			try {
				Hooks.callAll(SUSTAIN_HOOK, payload);
			} catch (error) {
				console.error(`${Manager.id} | a ${SUSTAIN_HOOK} listener failed`, error);
			}
			return { ok: true, count: entries.length, firstThisTurn };
		} catch (error) {
			console.error(`${Manager.id} | sustain failed`, error);
			return null;
		}
	}

	/* -------------------------------------------- */
	/*  Ending spells that were not sustained       */
	/* -------------------------------------------- */

	/**
	 * `pf2e.endTurn` (active GM only - core runs turn events there): end every
	 * effect/area of this caster that was neither cast nor Sustained this
	 * round. Things with no stamp from THIS combat (cast before combat, or in
	 * an earlier combat) get one free turn: they are stamped as if cast now
	 * and must be Sustained from the caster's next turn on. Needs the chat
	 * reminder, since its buttons are the only way to Sustain.
	 */
	static async _onEndTurn(combatant, encounter) {
		try {
			if (!game.user.isActiveGM) return;
			if (!Manager.setting(this.id, "expireUnsustained")) return;
			if (!Manager.setting(this.id, "chatMessage")) return;
			const actor = combatant?.actor;
			if (!actor?.isOfType?.("character") || actor.isDead) return;
			const stamp = this._endedTurnStamp(combatant, encounter);
			if (!stamp) return;
			const entries = this._activeSustained().get(actor.uuid) ?? [];
			const expired = [];
			const grace = [];
			for (const entry of entries) {
				const start = entry.doc.getFlag?.(Manager.id, "sustainStart") ?? null;
				const sustainedAt = entry.doc.getFlag?.(Manager.id, "sustainedAt") ?? null;
				if (this._sameStamp(sustainedAt, stamp) || this._sameStamp(start, stamp)) continue;
				const known =
					(start && start.combatId === stamp.combatId) || (sustainedAt && sustainedAt.combatId === stamp.combatId);
				if (known) expired.push(entry);
				else grace.push(entry);
			}
			await Promise.allSettled(
				grace.map((entry) => entry.doc.update({ [`flags.${Manager.id}.sustainStart`]: stamp }))
			);
			if (!expired.length) return;
			await this._endEntries(expired);
			this._postEnded(actor, expired);
		} catch (error) {
			console.error(`${Manager.id} | ending unsustained spells failed`, error);
		}
	}

	/**
	 * `{combatId, round}` of the turn that JUST ENDED. Core runs turn events
	 * after the Combat update, so when the caster was last in the order
	 * `combat.round` is already the next round. pf2e writes the ended turn's
	 * round to `flags.pf2e.roundOfLastTurnEnd` right before `pf2e.endTurn`,
	 * so use that and fall back to the combat's round.
	 */
	static _endedTurnStamp(combatant, encounter) {
		const base = this._combatStamp(encounter ?? combatant?.combat ?? game.combat);
		if (!base) return null;
		const ended = Number(combatant?.flags?.pf2e?.roundOfLastTurnEnd);
		return Number.isFinite(ended) && ended > 0 ? { combatId: base.combatId, round: ended } : base;
	}

	/** Delete expired effects (batched per target) and areas. */
	static async _endEntries(entries) {
		const byTarget = new Map();
		const jobs = [];
		for (const entry of entries) {
			if (entry.kind === "effect") {
				const list = byTarget.get(entry.target) ?? [];
				list.push(entry.doc.id);
				byTarget.set(entry.target, list);
			} else if (entry.kind === "region") {
				jobs.push(entry.doc.delete());
			}
		}
		for (const [target, ids] of byTarget) jobs.push(target.deleteEmbeddedDocuments("Item", ids));
		const results = await Promise.allSettled(jobs);
		for (const result of results) {
			if (result.status === "rejected") {
				console.warn(`${Manager.id} | could not end an unsustained spell`, result.reason);
			}
		}
	}

	/** One public chat line per spell that ended. */
	static _postEnded(caster, entries) {
		const bySpell = new Map();
		for (const entry of entries) {
			const list = bySpell.get(entry.spellName) ?? [];
			list.push(entry);
			bySpell.set(entry.spellName, list);
		}
		const lines = [...bySpell.entries()].map(([spellName, list]) => {
			const targets = [...new Set(list.map((e) => e.target?.name).filter(Boolean))];
			const parts = [...targets];
			if (list.some((e) => e.kind === "region")) parts.push(Manager.localize("sustain.areaWord"));
			const on = parts.length ? ` ${Manager.localize("sustain.endedOn", { list: parts.join(", ") })}` : "";
			return `<li>${this._escapeHtml(spellName)}${this._escapeHtml(on)}</li>`;
		});
		const content = `<div class="vibe-sustain-reminder"><p><i class="fa-solid fa-hourglass-end"></i> ${this._escapeHtml(
			Manager.localize("sustain.ended", { caster: caster.name })
		)}</p><ul>${lines.join("")}</ul></div>`;
		ChatMessage.create({ content, speaker: { alias: "PF2e VibeModuleRP" } }).catch((error) =>
			console.warn(`${Manager.id} | could not post the sustain-ended message`, error)
		);
	}

	/* -------------------------------------------- */
	/*  Spell areas (regions)                       */
	/* -------------------------------------------- */

	/**
	 * Active GM: when a region is placed from a sustained spell - pf2e's own
	 * "Place template" (flags.pf2e.origin) or a persistent Area Effects area
	 * carrying the same origin - stamp our `sustain` flag on it so it is
	 * reminded about and ends when not sustained. Instant Area Effects regions
	 * are skipped (they delete themselves).
	 */
	static async _onCreateRegion(region) {
		try {
			if (!game.user.isActiveGM) return;
			if (region.getFlag(Manager.id, "instant")) return;
			if (region.getFlag(Manager.id, "sustain")) return;
			const origin = region.flags?.pf2e?.origin ?? null;
			const spellUuid = origin?.uuid ?? null;
			const casterUuid = origin?.actor ?? origin?.actorUuid ?? region.getFlag(Manager.id, "casterActorUuid") ?? null;
			if (!spellUuid || !casterUuid) return;
			const spell = await fromUuid(spellUuid).catch(() => null);
			if (spell?.type !== "spell") return;
			const sustained =
				!!spell.system?.duration?.sustained || this._extraSpellNames().includes(spell.name);
			if (!sustained) return;
			await this.trackRegion(region, {
				casterUuid,
				spellName: spell.name,
				spellUuid: spell.uuid,
				img: spell.img,
				maxRounds: this._roundsFromText(spell.system?.duration?.value)
			});
		} catch (error) {
			console.warn(`${Manager.id} | could not track the sustained area "${region?.name}"`, error);
		}
	}

	/**
	 * Mark any region as a sustained spell area (also exposed as
	 * `api.sustain.trackRegion` for spells that place areas their own way).
	 * `data`: `{casterUuid, spellName, spellUuid?, img?, maxRounds?}`.
	 * Must be called by a user who can update the region (GM).
	 */
	static async trackRegion(region, data) {
		if (!region || !data?.casterUuid || !data?.spellName) return;
		const update = {
			[`flags.${Manager.id}.sustain`]: {
				casterUuid: data.casterUuid,
				spellName: data.spellName,
				spellUuid: data.spellUuid ?? null,
				img: data.img ?? null,
				maxRounds: Number.isFinite(data.maxRounds) ? data.maxRounds : null
			}
		};
		const stamp = this._startStamp();
		if (stamp && !region.getFlag(Manager.id, "sustainStart")) update[`flags.${Manager.id}.sustainStart`] = stamp;
		await region.update(update);
	}

	/** "1 minute" -> 10, "3 rounds" -> 3; null for anything else. */
	static _roundsFromText(text) {
		const match = String(text ?? "").match(/(\d+)\s*(round|minute|hour|day)/i);
		if (!match) return null;
		const factor = { round: 1, minute: 10, hour: 600, day: 14400 }[match[2].toLowerCase()];
		return Number(match[1]) * factor;
	}

	/* -------------------------------------------- */
	/*  Patching the Sustained flag on effect copies */
	/* -------------------------------------------- */

	/**
	 * The system's spell effects (e.g. "Spell Effect: Leaden Steps") often lack
	 * the Sustained flag even though their spell has it, so origin-based
	 * detection misses them. The locked system compendium can't be edited, but
	 * the flag only matters on the copies on actors - patch every copy as it is
	 * created. Runs on the creating client (post-create update; the flag
	 * survives reloads because actor items live in the world DB). The originals
	 * stay untouched.
	 *
	 * The same update also stamps the combat round the effect started in
	 * (`sustainStart` flag) so the reminder can show an [elapsed/max] duration
	 * counter. Stamping is independent of the `patchEffects` setting and only
	 * happens while a combat is running - otherwise the start is unknown.
	 */
	static async _onCreateItem(item, options, userId) {
		// createItem passes (document, options, userId) - only the creating client patches.
		if (userId !== game.user.id) return;
		if (item.type !== "effect") return;
		const spellName = this._spellNameFromEffect(item.name);
		if (!spellName) return;
		let sustained = !!item.system?.duration?.sustained;
		if (!sustained) {
			if (!Manager.setting(this.id, "patchEffects")) return;
			// When the spell's AREA is what is sustained (Circle of Weakness),
			// its markers and per-save results are not sustained themselves -
			// the area is listed and ended instead.
			if (this._belongsToSustainedArea(item, spellName)) return;
			sustained = this._extraSpellNames().includes(spellName)
				? true
				: await this._lookupSpellSustained(spellName);
			if (!sustained) return;
		}
		const update = {};
		if (!item.system?.duration?.sustained) update["system.duration.sustained"] = true;
		const stamp = this._startStamp();
		if (stamp && !item.getFlag?.(Manager.id, "sustainStart")) {
			update[`flags.${Manager.id}.sustainStart`] = stamp;
		}
		if (!Object.keys(update).length) return;
		try {
			await item.update(update);
		} catch (error) {
			console.warn(`${Manager.id} | could not patch "${item.name}"`, error);
		}
	}

	/**
	 * Is this effect a marker of a persistent area (`areaOrigin` on a region
	 * that is not instant), or does its caster have a live tracked sustained
	 * area of the same spell?
	 */
	static _belongsToSustainedArea(item, spellName) {
		const areaOrigin = item.getFlag?.(Manager.id, "areaOrigin") ?? null;
		if (typeof areaOrigin === "string" && areaOrigin.includes(".RegionBehavior.")) return true;
		const casterUuid = item.system?.context?.origin?.actor ?? null;
		if (!casterUuid) return false;
		for (const scene of game.scenes ?? []) {
			for (const region of scene.regions ?? []) {
				const sustain = region.getFlag?.(Manager.id, "sustain");
				if (sustain?.casterUuid === casterUuid && sustain?.spellName === spellName) return true;
			}
		}
		return false;
	}

	/** Combat round an effect started in, or null when no combat is running. */
	static _startStamp() {
		const combat = game.combat;
		if (!combat?.started || !Number.isFinite(combat.round)) return null;
		return { combatId: combat.id ?? null, round: combat.round };
	}

	/**
	 * Max duration of an effect in rounds (1 minute = 10 rounds), or null when
	 * the duration is not a plain number (unlimited, encounter, ...).
	 */
	static _maxRounds(effect) {
		const duration = effect.system?.duration ?? {};
		const value = Number(duration.value);
		if (!Number.isFinite(value) || value <= 0) return null;
		const factor = { rounds: 1, minutes: 10, hours: 600, days: 14400 }[
			String(duration.unit ?? "").toLowerCase()
		];
		if (!factor) return null;
		return value * factor;
	}

	/**
	 * Combat rounds elapsed since the effect started (1 on the casting round),
	 * or null when the start is unknown (unstamped effect, out-of-combat cast,
	 * or a different combat).
	 */
	static _elapsedRounds(effect) {
		const stamp = effect.getFlag?.(Manager.id, "sustainStart") ?? null;
		const combat = game.combat;
		if (!stamp || !combat?.started) return null;
		if (stamp.combatId && stamp.combatId !== combat.id) return null;
		if (!Number.isFinite(stamp.round)) return null;
		return Math.max(1, combat.round - stamp.round + 1);
	}

	/**
	 * Resolve whether the spell named `spellName` is sustained, looking it up
	 * lazily (per unique name, cached) instead of scanning the whole pack up
	 * front - no index-field or timing dependencies. Checks the system's spells
	 * pack first, then homebrew spells in the world Items directory.
	 */
	static async _lookupSpellSustained(spellName) {
		if (this._spellCache.has(spellName)) return this._spellCache.get(spellName);
		let sustained = false;
		let definitive = false;
		try {
			const pack = game.packs.get(SYSTEM_SPELLS_PACK);
			if (pack) {
				const index = await pack.getIndex();
				const entry = index.find((e) => e.type === "spell" && e.name === spellName);
				if (entry) {
					const doc = await pack.getDocument(entry._id);
					sustained = !!doc?.system?.duration?.sustained;
					definitive = true;
				} else {
					// Index loaded fine - the spell is genuinely not in the system pack.
					definitive = true;
				}
			}
			if (!sustained) {
				const worldSpell = game.items?.find((i) => i.type === "spell" && i.name === spellName);
				if (worldSpell) {
					sustained = !!worldSpell.system?.duration?.sustained;
					definitive = true;
				}
			}
		} catch (error) {
			// Do NOT cache failures - a transient error must not poison the lookup.
			console.warn(`${Manager.id} | could not look up spell "${spellName}"`, error);
			return false;
		}
		if (definitive) this._spellCache.set(spellName, sustained);
		return sustained;
	}

	/** Parse the comma-separated `extraSpells` setting into a list of names. */
	static _extraSpellNames() {
		return String(Manager.setting(this.id, "extraSpells") ?? "")
			.split(",")
			.map((name) => name.trim())
			.filter(Boolean);
	}

	/**
	 * Effect name -> spell name, or null. Also strips save-degree suffixes so
	 * variants like "Spell Effect: Leaden Steps (Failure)" resolve to the base
	 * spell ("Leaden Steps") for the sustained lookup.
	 */
	static _spellNameFromEffect(name) {
		if (typeof name !== "string" || !name.startsWith(EFFECT_NAME_PREFIX)) return null;
		let spellName = name.slice(EFFECT_NAME_PREFIX.length);
		const stripped = spellName.replace(/\s*\([^)]*\)\s*$/, "");
		if (stripped && stripped !== spellName) spellName = stripped;
		return spellName.trim() || null;
	}

	/* -------------------------------------------- */
	/*  Tracker badge                               */
	/* -------------------------------------------- */

	static _onCombatUpdate(combat, changed, options, userId) {
		if (!game.user.isGM) return;
		this._scheduleBadgeRefresh();
	}

	static _onItemChanged(item, data, userId) {
		if (!game.user.isGM) return;
		this._scheduleBadgeRefresh();
	}

	static _scheduleBadgeRefresh() {
		clearTimeout(this._refreshTimer);
		this._refreshTimer = setTimeout(() => this._refreshBadgeState(), 300);
	}

	/** GM-only: recompute the badge set and broadcast it when it changed. */
	static _refreshBadgeState() {
		if (!game.user.isGM) return;
		const uuids = [...this._activeSustained().keys()].sort();
		const key = uuids.join(",");
		if (key === this._lastBadgeKey) return;
		this._lastBadgeKey = key;
		this._badgedCasters = new Set(uuids);
		if (Manager.setting(this.id, "trackerBadge")) {
			game.socket.emit(SOCKET_EVENT, { action: SOCKET_ACTION_BADGES, uuids });
		}
		this._applyBadges();
	}

	static _onSocketMessage(data, userId) {
		try {
			if (data?.action === SOCKET_ACTION_SUSTAIN) {
				if (!game.user.isActiveGM) return;
				this._gmSustain(data.casterUuid, data.spellName, userId).then((result) =>
					game.socket.emit(
						SOCKET_EVENT,
						{ action: SOCKET_ACTION_SUSTAIN_RESULT, requestId: data.requestId, result: result ?? null },
						{ recipients: [userId] }
					)
				);
				return;
			}
			if (data?.action === SOCKET_ACTION_SUSTAIN_RESULT) {
				if (!game.users.get(userId)?.isGM) return;
				const pending = this._pendingSustains.get(data.requestId);
				if (!pending) return;
				clearTimeout(pending.timer);
				this._pendingSustains.delete(data.requestId);
				pending.resolve(data.result ?? null);
				return;
			}
			if (data?.action !== SOCKET_ACTION_BADGES || !Array.isArray(data.uuids)) return;
			if (!game.users.get(userId)?.isGM) return;
			this._badgedCasters = new Set(data.uuids);
			this._applyBadges();
		} catch (error) {
			console.error(`${Manager.id} | sustain-reminder socket handler failed`, error);
		}
	}

	static _onRenderCombatTracker(app, html) {
		this._applyBadges(html);
	}

	static _applyBadges(root) {
		if (!Manager.setting(this.id, "trackerBadge")) return;
		const element = root ?? ui.combat?.element;
		if (!element) return;
		const combatants = game.combat?.combatants;
		const state = this._badgedCasters;
		for (const li of element.querySelectorAll("li.combatant")) {
			const combatant = combatants?.get(li.dataset.combatantId);
			const actor = combatant?.actor;
			const has = !!actor && state.has(actor.uuid);
			li.classList.toggle("vibe-sustained", has);
			const nameEl = li.querySelector(".token-name .name");
			if (!nameEl) continue;
			let icon = nameEl.querySelector(".vibe-sustain-badge");
			if (has && !icon) {
				icon = document.createElement("i");
				icon.className = "vibe-sustain-badge fa-solid fa-hand-holding";
				icon.dataset.tooltip = Manager.localize("sustain.badgeTooltip");
				icon.setAttribute("aria-label", Manager.localize("sustain.badgeTooltip"));
				nameEl.append(icon);
			} else if (!has && icon) {
				icon.remove();
			}
		}
	}
}
