import { Manager } from "../core/manager.js";

const DYING_SLUG = "dying";
const WOUNDED_SLUG = "wounded";
const DEAD_SLUG = "dead";
const DOOMED_SLUG = "doomed";
const UNCONSCIOUS_SLUG = "unconscious";
/** Domain pf2e gives the recovery check (`rollRecovery` → Statistic slug `dying-recovery`). */
const RECOVERY_DOMAIN = "dying-recovery-check";
/** Dying change per recovery-check result (Player Core p.411; the table's ruling: no Wounded added). */
const RECOVERY_DELTA = { criticalSuccess: -2, success: -1, failure: 1, criticalFailure: 2 };
/** How long a deleted recovery card waits for its Hero Point reroll card. */
const REROLL_WINDOW_MS = 30_000;
/** Longest wait for Dice So Nice before applying a recovery result. */
const DICE_WAIT_MS = 15_000;
const PROMPT_FLAG = "recoveryPrompt";
/** How long a captured damage outcome stays valid for matching against an HP-to-zero update. */
const OUTCOME_WINDOW_MS = 10_000;
/** Dying 4 means death per the rules; used as the fallback max when the actor's derived max is unavailable. */
const DYING_DEATH_VALUE = 4;

const SOCKET_EVENT = `module.${Manager.id}`;
const SOCKET_ACTION_REQUEST = "dyingAutomationRequest";
const SOCKET_ACTION_RESULT = "dyingAutomationResult";
const GM_RESPONSE_TIMEOUT_MS = 20_000;

/**
 * Dying & Wounded Automation.
 *
 * The installed pf2e system has no automation for the Dying condition
 * (its Automation settings only cover dead-at-zero marking, encumbrance,
 * flanking, IWR, lootable NPCs, reach, expired effects and vision), so
 * dropping a PC to 0 HP leaves the GM to add everything by hand. This tool
 * closes the gap for player characters only (NPCs are untouched):
 *
 * - When a PC's HP goes from above 0 to exactly 0 from any damage, they
 *   gain Dying 1 - or Dying 2 if the dropping damage came from a critical
 *   hit - plus their current Wounded value, per PF2e rules.
 * - When a PC's HP goes back above 0 (healing), any Dying condition still
 *   present is removed entirely. Manual stabilization (recovery checks
 *   bringing Dying to 0 first) is left alone by the heal path.
 * - Any time the Dying condition is lost on a PC (healing, recovery checks,
 *   manual removal), Wounded 1 is granted or increased by 1, so the next
 *   knockdown starts Dying at the correct higher value.
 * - A PC at 0 HP whose Dying value reaches their max (the system's prepared
 *   `attributes.dying.max` - 4 by default, reduced by Doomed, raised by any
 *   max-increasing effects) fully dies: the Dead status effect (a core
 *   status effect, not a pf2e condition item) is applied and nothing else
 *   is touched. Death is detected on Dying/Doomed condition changes and
 *   after every HP change, so knockdowns landing at max, manual Dying bumps
 *   (damage while dying, failed recovery checks) and Doomed cutting the max
 *   below the current Dying value all kill the PC. The system removes Dead
 *   itself when HP rises above 0, so revival needs no module code. The whole
 *   death step is a module setting (`dying-automation.automateDeath`, world
 *   scope, default on): when disabled, no Dead is ever applied automatically
 *   and a knockdown that would land at max Dying just applies Dying capped
 *   at the PC's max.
 * - Recovery checks apply themselves: every recovery check posted by this
 *   client (sheet d20, Party Hub d20, the auto roll) changes Dying by -2 / -1 /
 *   +1 / +2 for crit success / success / failure / crit failure once Dice So
 *   Nice is done (no Wounded added - the table's ruling). Reaching Dying 0
 *   at 0 HP leaves the PC Unconscious (Dying's granted Unconscious goes with
 *   it, and pf2e counts a 0 HP creature with neither as dead). A Hero Point
 *   reroll undoes the first result and applies the kept one.
 * - Heroic Recovery card (Player Core p.412): at the start of a dying PC's
 *   turn with Hero Points, the Party Hub's auto roll posts a card with
 *   Stabilize (spend all Hero Points, lose Dying without Wounded, stay
 *   Unconscious at 0 HP) and Roll buttons for the owner and the GM.
 * - Healed above 0 HP: the leftover Unconscious from a stabilized PC is removed.
 *
 * Detection rides the system's own plumbing: `applyDamage()` passes the
 * signed HP delta as the `damageTaken` update option (and `_preUpdate`
 * injects it for every HP change on player-owned actors), and the strike's
 * degree of success arrives as the `outcome` argument - which the system
 * never persists, so `applyDamage` is wrapped here to capture outcomes for
 * actors it just dropped to 0 HP.
 *
 * Only the client whose action caused each document change acts (the
 * `userId` guard on the hooks). Condition writes need OWNER permission on
 * the actor, so when the causer doesn't own the target PC (another player's
 * heal or AoE dropping an ally), the write is routed through a connected GM
 * over the shared module socket - the same pattern as ShieldedArmTool.
 * Locked conditions (copies managed by effect rule elements) are never
 * touched, mirroring FrightenedDecayTool.
 */
export class DyingAutomationTool {
	static id = "dying-automation";
	static category = "dying-automation";
	static enabledDefault = true;

	/**
	 * World-scoped: when a PC at 0 HP reaches their max Dying value, apply the
	 * Dead status effect automatically. Read live at each death check, so
	 * toggling it takes effect without a reload.
	 */
	static settings = [
		{
			key: "automateDeath",
			type: Boolean,
			default: true,
			scope: "world",
			config: true
		}
	];

	/** actor.uuid -> {outcome, timestamp} captured by the applyDamage wrapper */
	static _droppedOutcomes = new Map();
	/** actor.uuid -> last observed HP value, fallback when damageTaken is absent */
	static _lastKnownHp = new Map();
	/** Pending GM condition-write requests, keyed by request id. */
	static _pendingGmRequests = new Map();
	static _originalApplyDamage = null;
	/** messageId -> {actorUuid, outcome, snapshot} for recovery checks this client applied. */
	static _appliedRecovery = new Map();
	/** actor.uuid -> {outcome, snapshot, time}: applied card deleted, waiting for its reroll card. */
	static _rerollPending = new Map();
	/** Prompt cards whose button is being handled on this client. */
	static _promptBusy = new Set();
	/** Dying item ids deleted by Heroic Recovery (no Wounded; backup for the delete option). */
	static _noWoundedIds = new Set();

	/* -------------------------------------------- */
	/*  Lifecycle                                   */
	/* -------------------------------------------- */

	static ready() {
		this.#patchApplyDamage();
		Hooks.on("updateActor", this._onUpdateActor.bind(this));
		Hooks.on("createItem", this._onItemChange.bind(this));
		Hooks.on("updateItem", this._onItemChange.bind(this));
		Hooks.on("deleteItem", this._onDeleteItem.bind(this));
		Hooks.on("createChatMessage", this._onCreateMessage.bind(this));
		Hooks.on("deleteChatMessage", this._onDeleteMessage.bind(this));
		Hooks.on("renderChatMessageHTML", this._onRenderChatMessage.bind(this));
		game.socket.on(SOCKET_EVENT, this._onSocketMessage.bind(this));
		console.debug(`${Manager.id} | dying-automation hooks installed`);
	}

	/* -------------------------------------------- */
	/*  Crit capture                                */
	/* -------------------------------------------- */

	/**
	 * Wraps `applyDamage` so the call's `outcome` ("criticalSuccess" for a
	 * crit) is remembered for the knockdown handler. The record MUST be
	 * written before awaiting the original: the knockdown handler runs from
	 * the updateActor hook, which fires inside the awaited `update()` within
	 * `applyDamage` - writing only afterwards would always be too late.
	 */
	static #patchApplyDamage() {
		const actorClass = CONFIG.Actor?.documentClass;
		if (!actorClass?.prototype?.applyDamage) {
			console.warn(`${Manager.id} | dying-automation: Actor.applyDamage not found, crit detection disabled`);
			return;
		}
		this._originalApplyDamage = actorClass.prototype.applyDamage;
		const tool = this;
		actorClass.prototype.applyDamage = async function (...args) {
			try {
				const outcome = args[0]?.outcome ?? null;
				tool._droppedOutcomes.set(this.uuid, { outcome: String(outcome ?? ""), timestamp: Date.now() });
				return await tool._originalApplyDamage.apply(this, args);
			} finally {
				// Not a knockdown after all -> drop the provisional record.
				try {
					const hp = Number(this.system?.attributes?.hp?.value);
					if (Number.isFinite(hp) && hp > 0) tool._droppedOutcomes.delete(this.uuid);
				} catch (error) {
					console.error(`${Manager.id} | dying-automation: outcome capture failed`, error);
				}
			}
		};
	}

	/** Returns whether the most recent damage application dropped this actor via a critical, consuming the record. */
	static _consumeCritOutcome(actor) {
		const entry = this._droppedOutcomes.get(actor.uuid);
		this._droppedOutcomes.delete(actor.uuid);
		if (!entry || Date.now() - entry.timestamp > OUTCOME_WINDOW_MS) return false;
		return entry.outcome === "criticalSuccess";
	}

	/* -------------------------------------------- */
	/*  HP transitions                              */
	/* -------------------------------------------- */

	static async _onUpdateActor(actor, update, options, userId) {
		try {
			if (userId !== game.user.id) return;
			// No ownership gate here: a causer who doesn't own the PC (another
			// player's heal or AoE) is precisely the case routed to the GM.
			if (!actor?.isOfType?.("character")) return;
			const newHp = Number(actor.system?.attributes?.hp?.value);
			if (!Number.isFinite(newHp)) return;

			let previousHp = this._lastKnownHp.get(actor.uuid);
			const damageTaken = Number(options?.damageTaken);
			if (Number.isFinite(damageTaken) && damageTaken !== 0) {
				// Positive = damage taken, negative = healing received (system convention).
				previousHp = newHp + damageTaken;
			}

			if (previousHp === undefined || !Number.isFinite(previousHp)) {
				this._lastKnownHp.set(actor.uuid, newHp);
				await this._checkForDeath(actor);
				return;
			}
			this._lastKnownHp.set(actor.uuid, newHp);

			if (newHp === 0 && previousHp > 0) {
				await this._onKnockdown(actor);
			} else if (newHp > 0 && previousHp === 0) {
				await this._onHealedAboveZero(actor);
			}
			await this._checkForDeath(actor);
		} catch (error) {
			console.error(`${Manager.id} | dying-automation failed`, error);
		}
	}

	/** HP crossed from above zero to zero: apply the rules-correct starting Dying value, capped at this PC's max. */
	static async _onKnockdown(actor) {
		if (actor.getCondition?.(DYING_SLUG)) return;
		const maxDying = this._maxDying(actor);
		if (maxDying <= 0) return; // Doomed cut the max to 0: the death check applies Dead.
		const wasCritical = this._consumeCritOutcome(actor);
		const woundedValue = Number(actor.getCondition?.(WOUNDED_SLUG)?.value) || 0;
		const startValue = Math.min((wasCritical ? 2 : 1) + woundedValue, maxDying);
		if (startValue >= maxDying && this._deathAutomationEnabled()) {
			// The knockdown itself lands the PC at max Dying: die outright.
			await this._writeCondition(actor, "applyDead");
			return;
		}
		// With death automation off (or a non-fatal start value), just apply
		// Dying capped at the actor's max — the PC stays at max Dying, Dead is manual.
		await this._writeCondition(actor, "applyDying", startValue);
	}

	/** HP climbed back above zero: remove Dying only if it is still present (manual stabilization stays respected). */
	static async _onHealedAboveZero(actor) {
		const dying = actor.getCondition?.(DYING_SLUG);
		if (dying && !dying.isLocked) await this._writeCondition(actor, "removeDying");
		// A stabilized PC keeps a standalone Unconscious at 0 HP; healing wakes them (Player Core p.413).
		if (this._standaloneUnconscious(actor)) await this._writeCondition(actor, "removeUnconscious");
	}

	/** An Unconscious condition item that no other item grants (Dying's own copy leaves with Dying). */
	static _standaloneUnconscious(actor) {
		return (actor?.itemTypes?.condition ?? []).find((item) =>
			(item.slug ?? item.system?.slug) === UNCONSCIOUS_SLUG && !item.isLocked && !item.flags?.pf2e?.grantedBy
		) ?? null;
	}

	/* -------------------------------------------- */
	/*  Death at max Dying                          */
	/* -------------------------------------------- */

	/** The Dying value at which this PC dies: the system's derived max (4 minus Doomed, plus max-raising effects). */
	static _maxDying(actor) {
		const max = Number(actor?.system?.attributes?.dying?.max);
		return Number.isFinite(max) ? Math.max(max, 0) : DYING_DEATH_VALUE;
	}

	/** Whether the death-at-max-Dying automation is enabled (module setting, world scope). */
	static _deathAutomationEnabled() {
		try {
			return Manager.setting(this.id, "automateDeath") !== false;
		} catch (error) {
			return true; // Setting not registered yet (pre-migration world): keep the prior behavior.
		}
	}

	/**
	 * Applies the Dead status effect to a PC at 0 HP whose Dying value has
	 * reached their max (or whose max was cut to 0 by Doomed). Only Dead is
	 * written - Dying and Wounded are left exactly as they are, and the
	 * system removes Dead on its own when HP climbs back above 0. Dead is a
	 * CORE status effect (not a pf2e condition item), so it is toggled via
	 * `Actor#toggleStatusEffect` like the system's own heal path.
	 */
	static async _checkForDeath(actor) {
		if (!this._deathAutomationEnabled()) return;
		if (!actor?.isOfType?.("character")) return;
		if (actor.isDead) return;
		const hp = Number(actor.system?.attributes?.hp?.value);
		if (!Number.isFinite(hp) || hp !== 0) return;
		const maxDying = this._maxDying(actor);
		const dyingValue = Number(actor.getCondition?.(DYING_SLUG)?.value) || 0;
		if (maxDying > 0 && dyingValue < maxDying) return;
		await this._writeCondition(actor, "applyDead");
	}

	/**
	 * Watches Dying/Doomed condition writes (our knockdowns, manual bumps,
	 * macros, other automation - any source) and kills the PC when Dying
	 * reaches max. v14 hook signature quirk: `createItem` fires as
	 * (doc, options, userId) while `updateItem` fires as
	 * (doc, change, options, userId), so the acting user id is normalized.
	 */
	static _onItemChange(item, data, options, userId) {
		try {
			if (item.type !== "condition") return;
			const slug = item.slug ?? item.system?.slug;
			if (slug !== DYING_SLUG && slug !== DOOMED_SLUG) return;
			const actingUserId = typeof options === "string" ? options : userId;
			if (actingUserId !== game.user.id) return;
			const actor = item.actor;
			if (!actor?.isOfType?.("character")) return;
			this._checkForDeath(actor).catch((error) =>
				console.error(`${Manager.id} | dying-automation death check failed`, error)
			);
		} catch (error) {
			console.error(`${Manager.id} | dying-automation condition-change handler failed`, error);
		}
	}

	/* -------------------------------------------- */
	/*  Condition writes (owner direct, else GM)    */
	/* -------------------------------------------- */

	/**
	 * Writes a condition change on a PC. Condition items are embedded items,
	 * so the server requires OWNER on the parent actor; the causer applies
	 * directly when permitted, otherwise the first connected GM does it via
	 * the module socket. Degrades to a warning when no GM is available -
	 * everything stays manually fixable.
	 */
	static async _writeCondition(actor, op, value) {
		if (actor.testUserPermission(game.user, "OWNER")) {
			await this._applyConditionOp(actor, op, value);
			return;
		}
		const result = await this.#requestGmWrite(actor.uuid, op, value);
		if (result.noGm) {
			console.warn(`${Manager.id} | dying-automation: no GM connected to ${op} on ${actor.name}`);
			ui.notifications.warn(
				Manager.localize("dyingAutomation.notify.noGm", { name: actor.name })
			);
		} else if (!result.applied) {
			console.warn(`${Manager.id} | dying-automation: GM could not ${op} on ${actor.name}`);
		}
	}

	/**
	 * Executes one condition operation with defensive re-validation. Runs
	 * either locally or on the GM's client; both paths end here.
	 */
	static async _applyConditionOp(actor, op, value) {
		if (!actor?.isOfType?.("character")) return false;
		if (op === "applyDying") {
			if ((Number(actor.system?.attributes?.hp?.value) || 0) > 0) return false;
			if (actor.getCondition?.(DYING_SLUG)) return false;
			await actor.increaseCondition(DYING_SLUG, { value: Math.min(Number(value) || 1, this._maxDying(actor)) });
			return true;
		}
		if (op === "applyDead") {
			if ((Number(actor.system?.attributes?.hp?.value) || 0) !== 0) return false;
			if (actor.isDead) return false;
			// Overlay = the status replaces the token's icon (big red X), exactly like
			// the system's own dead toggle (pf2e.mjs uses { overlay: true } too).
			await actor.toggleStatusEffect(DEAD_SLUG, { active: true, overlay: true });
			return true;
		}
		if (op === "removeDying") {
			const dying = actor.getCondition?.(DYING_SLUG);
			if (!dying || dying.isLocked) return false;
			await actor.decreaseCondition(DYING_SLUG, { forceRemove: true });
			return true;
		}
		if (op === "removeUnconscious") {
			if ((Number(actor.system?.attributes?.hp?.value) || 0) <= 0) return false;
			const unconscious = this._standaloneUnconscious(actor);
			if (!unconscious) return false;
			await unconscious.delete();
			return true;
		}
		return false;
	}

	/* -------------------------------------------- */
	/*  GM routing via module socket                */
	/* -------------------------------------------- */

	static _onSocketMessage(data, userId) {
		try {
			if (!data?.action) return;
			if (data.action === SOCKET_ACTION_REQUEST) {
				if (!game.user.isGM) return;
				this.#handleGmRequest(data, userId).catch((error) =>
					console.error(`${Manager.id} | dying-automation GM request failed`, error)
				);
			} else if (data.action === SOCKET_ACTION_RESULT) {
				this.#handleGmResult(data);
			}
		} catch (error) {
			console.error(`${Manager.id} | dying-automation socket handler failed`, error);
		}
	}

	/** Ask the first connected GM to write the condition on an actor this user doesn't own. */
	static #requestGmWrite(actorUuid, op, value) {
		return new Promise((resolve) => {
			const gm = game.users.find((user) => user.isGM && user.active);
			if (!gm) {
				resolve({ applied: false, noGm: true });
				return;
			}
			const requestId = foundry.utils.randomID();
			const timer = setTimeout(() => {
				this._pendingGmRequests.delete(requestId);
				resolve({ applied: false, timeout: true });
			}, GM_RESPONSE_TIMEOUT_MS);
			this._pendingGmRequests.set(requestId, { resolve, timer });
			// Plain serializable payload only - uuids and numbers survive the socket.
			game.socket.emit(
				SOCKET_EVENT,
				{ action: SOCKET_ACTION_REQUEST, requestId, actorUuid, op, value },
				{ recipients: [gm.id] }
			);
		});
	}

	/** GM-only: re-validate and execute the requested condition write. */
	static async #handleGmRequest(data, userId) {
		const { requestId, actorUuid, op } = data;
		if (!requestId || !actorUuid || !op) return;
		let applied = false;
		try {
			const actor = await fromUuid(actorUuid);
			applied = await this._applyConditionOp(actor, op, data.value);
		} catch (error) {
			console.warn(`${Manager.id} | dying-automation: GM could not ${op} on ${actorUuid}`, error);
		}
		game.socket.emit(
			SOCKET_EVENT,
			{ action: SOCKET_ACTION_RESULT, requestId, applied },
			{ recipients: [userId] }
		);
	}

	/** Resolve a pending request when the GM reports back. */
	static #handleGmResult(data) {
		const pending = this._pendingGmRequests.get(data?.requestId);
		if (!pending) return;
		clearTimeout(pending.timer);
		this._pendingGmRequests.delete(data.requestId);
		pending.resolve({ applied: Boolean(data.applied) });
	}

	/* -------------------------------------------- */
	/*  Wounded follow-up                           */
	/* -------------------------------------------- */

	/**
	 * Any loss of the Dying condition on a PC (our heal removal, recovery
	 * checks reaching 0, manual deletion) grants Wounded 1 or increases the
	 * existing Wounded value, per the rules.
	 */
	static async _onDeleteItem(item, options, userId) {
		try {
			if (userId !== game.user.id) return;
			if (item.type !== "condition" || (item.slug ?? item.system?.slug) !== DYING_SLUG) return;
			// Heroic Recovery: losing Dying this way grants no Wounded (Player Core p.412).
			const heroic = this._noWoundedIds.delete(item.id);
			if (heroic || options?.vibeNoWounded) return;
			const actor = item.actor;
			if (!actor?.isOfType?.("character")) return;
			if (!actor.testUserPermission(game.user, "OWNER")) return;
			const existingWounded = actor.getCondition?.(WOUNDED_SLUG);
			if (existingWounded?.isLocked) return;
			if (actor.getCondition?.(DYING_SLUG)) return;
			await actor.increaseCondition(WOUNDED_SLUG);
		} catch (error) {
			console.error(`${Manager.id} | dying-automation wounded follow-up failed`, error);
		}
	}

	/* -------------------------------------------- */
	/*  Recovery checks                             */
	/* -------------------------------------------- */

	/** A dying PC at 0 HP who still has to roll recovery checks. */
	static _needsRecovery(actor) {
		if (!actor?.isOfType?.("character")) return false;
		if (actor.statuses?.has?.(DEAD_SLUG)) return false;
		if (Number(actor.system?.attributes?.hp?.value) !== 0) return false;
		return this._dyingValue(actor) > 0;
	}

	static _dyingValue(actor) {
		const dying = actor?.getCondition?.(DYING_SLUG);
		return Number(dying?.value ?? dying?.system?.value?.value) || 0;
	}

	static _heroPoints(actor) {
		return Number(actor?.system?.resources?.heroPoints?.value) || 0;
	}

	/** What the recovery result has to undo on a Hero Point reroll. */
	static _snapshot(actor) {
		return {
			dying: this._dyingValue(actor),
			wounded: Number(actor.getCondition?.(WOUNDED_SLUG)?.value) || 0,
			unconscious: !!this._standaloneUnconscious(actor),
			dead: !!actor.statuses?.has?.(DEAD_SLUG)
		};
	}

	/** Wait for Dice So Nice to show the roll (capped), so Dying never changes before the dice land. */
	static async _waitForDice(message) {
		const dice = game.dice3d;
		if (!dice?.waitFor3DAnimationByMessageID || !message?.id) return;
		await Promise.race([
			Promise.resolve(dice.waitFor3DAnimationByMessageID(message.id)).catch(() => null),
			new Promise((resolve) => setTimeout(resolve, DICE_WAIT_MS))
		]);
	}

	/**
	 * Every recovery check (sheet, Party Hub, auto roll, macros) is applied by
	 * the client that rolled it - the same client the hook's userId names.
	 * pf2e tags the roll with the `dying-recovery-check` domain (flat check).
	 */
	static _onCreateMessage(message, options, userId) {
		try {
			if (userId !== game.user.id) return;
			const context = message?.flags?.pf2e?.context;
			if (context?.type !== "flat-check" || !context.domains?.includes?.(RECOVERY_DOMAIN)) return;
			const outcome = context.outcome;
			if (!(outcome in RECOVERY_DELTA)) return;
			const actor = message.actor;
			if (!actor?.isOfType?.("character") || !actor.isOwner) return;
			const entry = { actorUuid: actor.uuid, outcome, snapshot: null, done: null };
			this._appliedRecovery.set(message.id, entry);
			entry.done = this._handleRecovery(message, actor, entry, !!context.isReroll).catch((error) =>
				console.error(`${Manager.id} | dying-automation: applying the recovery check failed`, error)
			);
		} catch (error) {
			console.error(`${Manager.id} | dying-automation recovery handler failed`, error);
		}
	}

	static async _handleRecovery(message, actor, entry, isReroll) {
		await this._waitForDice(message);
		if (isReroll) {
			const pending = this._rerollPending.get(actor.uuid);
			this._rerollPending.delete(actor.uuid);
			if (pending && Date.now() - pending.time <= REROLL_WINDOW_MS) {
				await pending.entry.done; // the first result may still be waiting for its dice
				const first = pending.entry;
				if (first.snapshot) {
					entry.snapshot = first.snapshot;
					if (first.outcome === entry.outcome) return; // kept result unchanged
					console.log(`${Manager.id} | dying-automation: recovery reroll on ${actor.name} - ${first.outcome} → ${entry.outcome}`);
					await this._restoreSnapshot(actor, first.snapshot);
					await this._applyRecovery(actor, entry.outcome, first.snapshot.dying);
					return;
				}
			} else {
				// No first result from this client to undo (e.g. a reload in between): never apply twice.
				console.log(`${Manager.id} | dying-automation: recovery reroll on ${actor.name} with no earlier result here - left manual`);
				return;
			}
		}
		if (!this._needsRecovery(actor)) return;
		entry.snapshot = this._snapshot(actor);
		await this._applyRecovery(actor, entry.outcome, entry.snapshot.dying);
	}

	/** The applied card was deleted: a Hero Point reroll card for it may follow (pf2e deletes, then re-posts). */
	static _onDeleteMessage(message) {
		const entry = this._appliedRecovery.get(message?.id);
		if (!entry) return;
		this._appliedRecovery.delete(message.id);
		this._rerollPending.set(entry.actorUuid, { entry, time: Date.now() });
	}

	/**
	 * Dying -2 / -1 / +1 / +2 from `base`, capped at the PC's max (the death
	 * check on the Dying update kills them there). Reaching 0 removes Dying
	 * (Wounded +1 via `_onDeleteItem`) and leaves the PC Unconscious.
	 */
	static async _applyRecovery(actor, outcome, base) {
		const delta = RECOVERY_DELTA[outcome];
		if (!delta) return;
		if (Number(actor.system?.attributes?.hp?.value) !== 0) return;
		const dying = actor.getCondition?.(DYING_SLUG);
		if (!dying || dying.isLocked) return;
		const target = Math.min(base + delta, Math.max(this._maxDying(actor), 1));
		console.log(`${Manager.id} | dying-automation: recovery ${outcome} on ${actor.name} - Dying ${base} → ${Math.max(target, 0)}`);
		if (target <= 0) {
			await actor.deleteEmbeddedDocuments("Item", [dying.id]);
			await this._ensureUnconscious(actor);
			return;
		}
		if (target !== this._dyingValue(actor)) await dying.update({ "system.value.value": target });
	}

	/** Stable at 0 HP = Unconscious (Dying's own copy leaves with Dying; pf2e treats 0 HP with neither as dead). */
	static async _ensureUnconscious(actor) {
		const has = (actor.itemTypes?.condition ?? []).some((item) => (item.slug ?? item.system?.slug) === UNCONSCIOUS_SLUG);
		if (!has) await actor.increaseCondition(UNCONSCIOUS_SLUG);
	}

	/** Undo a recovery result before the reroll's kept result is applied. */
	static async _restoreSnapshot(actor, snapshot) {
		if (!snapshot.dead && actor.statuses?.has?.(DEAD_SLUG)) {
			await actor.toggleStatusEffect(DEAD_SLUG, { active: false });
		}
		const dying = actor.getCondition?.(DYING_SLUG);
		if (dying) {
			if (!dying.isLocked && this._dyingValue(actor) !== snapshot.dying) {
				await dying.update({ "system.value.value": snapshot.dying });
			}
		} else if (snapshot.dying > 0) {
			// Dying brings its own Unconscious back; drop the standalone one we added.
			const unconscious = this._standaloneUnconscious(actor);
			if (unconscious && !snapshot.unconscious) await unconscious.delete();
			await actor.increaseCondition(DYING_SLUG, { value: snapshot.dying });
		}
		const wounded = actor.getCondition?.(WOUNDED_SLUG);
		const woundedNow = Number(wounded?.value) || 0;
		if (wounded && !wounded.isLocked && woundedNow !== snapshot.wounded) {
			if (snapshot.wounded <= 0) await wounded.delete();
			else await wounded.update({ "system.value.value": snapshot.wounded });
		}
	}

	/* -------------------------------------------- */
	/*  Turn start: auto roll / Heroic Recovery card */
	/* -------------------------------------------- */

	/**
	 * Called by the Party Hub's "Auto roll recovery checks" (the owner's
	 * client) at the start of a dying PC's turn: with Hero Points a card asks
	 * Stabilize or Roll first, without them the check is rolled right away.
	 */
	static async startTurnRecovery(actor, combat, combatant) {
		if (!actor?.isOwner || !this._needsRecovery(actor)) return;
		const points = this._heroPoints(actor);
		if (points > 0) {
			await this._postPrompt(actor, combat, combatant, points);
			return;
		}
		console.log(`${Manager.id} | dying-automation: auto-rolling the recovery check for ${actor.name}`);
		await this._rollRecovery(actor);
	}

	/** pf2e's own recovery check (DC 10 + Dying, feats included). Flat checks never show a dialog. */
	static _rollRecovery(actor) {
		return actor.rollRecovery();
	}

	static async _postPrompt(actor, combat, combatant, points) {
		const name = foundry.utils.escapeHTML(actor.name);
		const text = Manager.localize("dyingAutomation.prompt.text", {
			name,
			dying: this._dyingValue(actor),
			points
		});
		const content = `<div class="vibe-recovery-prompt">`
			+ `<p style="margin:0 0 0.4rem;">${text}</p>`
			+ `<div style="display:flex;gap:0.35rem;">`
			+ `<button type="button" data-vibe-recovery="stabilize"><i class="fa-solid fa-circle-h"></i> ${Manager.localize("dyingAutomation.prompt.stabilize")}</button>`
			+ `<button type="button" data-vibe-recovery="roll"><i class="fa-solid fa-dice-d20"></i> ${Manager.localize("dyingAutomation.prompt.roll")}</button>`
			+ `</div></div>`;
		await ChatMessage.create({
			speaker: ChatMessage.getSpeaker({ actor, token: combatant?.token }),
			content,
			flags: {
				[Manager.id]: {
					actionTracker: { hide: true },
					[PROMPT_FLAG]: {
						actorUuid: actor.uuid,
						combatId: combat?.id ?? null,
						combatantId: combatant?.id ?? null,
						round: combat?.round ?? null,
						status: "pending"
					}
				}
			}
		});
	}

	/** The card's turn is still running (same combat, round and combatant). */
	static _isPromptTurn(data) {
		if (!data?.combatId) return true;
		const combat = game.combats?.get(data.combatId);
		return !!combat?.started && combat.round === data.round && combat.combatant?.id === data.combatantId;
	}

	/** Buttons work for the PC's owner and the GM, while the card is unanswered, during that turn. */
	static _onRenderChatMessage(message, html) {
		const data = message.getFlag?.(Manager.id, PROMPT_FLAG);
		if (!data) return;
		const root = html instanceof HTMLElement ? html : html?.[0];
		const buttons = root?.querySelectorAll?.("button[data-vibe-recovery]");
		if (!buttons?.length) return;
		const actor = fromUuidSync(data.actorUuid);
		const usable = data.status === "pending" && !!actor?.isOwner && this._isPromptTurn(data) && this._needsRecovery(actor);
		for (const button of buttons) {
			const action = button.dataset.vibeRecovery;
			if (!usable || (action === "stabilize" && this._heroPoints(actor) <= 0)) {
				button.disabled = true;
				if (actor && !actor.isOwner) button.dataset.tooltip = Manager.localize("dyingAutomation.prompt.notOwner");
				continue;
			}
			button.addEventListener("click", (event) => {
				event.preventDefault();
				event.stopPropagation();
				for (const other of buttons) other.disabled = true;
				this._onPromptClick(message, action).catch((error) =>
					console.error(`${Manager.id} | dying-automation: recovery card button failed`, error)
				);
			});
		}
	}

	static async _onPromptClick(message, action) {
		if (this._promptBusy.has(message.id)) return;
		this._promptBusy.add(message.id);
		try {
			const data = game.messages.get(message.id)?.getFlag?.(Manager.id, PROMPT_FLAG);
			if (!data || data.status !== "pending") return;
			const actor = await fromUuid(data.actorUuid);
			if (!actor?.isOwner) return;
			if (!this._isPromptTurn(data)) {
				ui.notifications.warn(Manager.localize("dyingAutomation.prompt.turnOver"));
				return;
			}
			if (!this._needsRecovery(actor)) {
				ui.notifications.info(Manager.localize("dyingAutomation.prompt.notDying", { name: actor.name }));
				await this._closePrompt(message, Manager.localize("dyingAutomation.prompt.notDying", { name: foundry.utils.escapeHTML(actor.name) }));
				return;
			}
			const name = foundry.utils.escapeHTML(actor.name);
			if (action === "stabilize") {
				const points = this._heroPoints(actor);
				if (points <= 0) {
					ui.notifications.warn(Manager.localize("dyingAutomation.prompt.noPoints", { name: actor.name }));
					return;
				}
				await this._closePrompt(message, Manager.localize("dyingAutomation.prompt.stabilized", { name, points }));
				await this._heroicRecovery(actor);
				return;
			}
			await this._closePrompt(message, Manager.localize("dyingAutomation.prompt.rolled", { name }));
			await this._rollRecovery(actor);
		} finally {
			this._promptBusy.delete(message.id);
		}
	}

	/** Replace the buttons with what was chosen (author or GM; another owner leaves it as is). */
	static async _closePrompt(message, text) {
		const live = game.messages.get(message.id);
		if (!live?.canUserModify?.(game.user, "update")) return;
		await live.update({
			content: `<div class="vibe-recovery-prompt"><p style="margin:0;">${text}</p></div>`,
			[`flags.${Manager.id}.${PROMPT_FLAG}.status`]: "done"
		});
	}

	/**
	 * Heroic Recovery (Player Core p.412): spend ALL Hero Points, lose Dying
	 * entirely without gaining Wounded (an existing Wounded stays), stabilize
	 * at 0 HP - so Unconscious.
	 */
	static async _heroicRecovery(actor) {
		await actor.updateResource("hero-points", 0);
		const dying = actor.getCondition?.(DYING_SLUG);
		if (dying && !dying.isLocked) {
			this._noWoundedIds.add(dying.id);
			await actor.deleteEmbeddedDocuments("Item", [dying.id], { vibeNoWounded: true });
		}
		await this._ensureUnconscious(actor);
		console.log(`${Manager.id} | dying-automation: ${actor.name} used Heroic Recovery`);
	}
}
