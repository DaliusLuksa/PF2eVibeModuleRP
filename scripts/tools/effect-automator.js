import { Manager } from "../core/manager.js";
import { AreaEffectsTool } from "./area-effects.js";
import { rememberWindowPosition } from "../core/window-positions.js";

const MODULE_ROOT = "modules/pf2e-vibemodulerp";
const SOCKET_EVENT = `module.${Manager.id}`;
const SOCKET_APPLY_REQUEST = "effectAutomatorApplyRequest";
const SOCKET_APPLY_RESULT = "effectAutomatorApplyResult";
const GM_RESPONSE_TIMEOUT_MS = 20000;
/** Fired by SustainReminderTool on the GM's client when a caster Sustains a spell. */
const SUSTAIN_HOOK = `${Manager.id}.sustainSpell`;
/** Head start for pf2e's own expired-effect removal before our fallback cleanup. */
const EXPIRE_DELAY_MS = 1500;
/** Longest wait for a Dice So Nice animation before moving on. */
const DICE_TIMEOUT_MS = 8000;

/** Damage multiplier per save outcome (basic save, Player Core p.404). */
const DAMAGE_MULTIPLIERS = {
	criticalSuccess: 0,
	success: 0.5,
	failure: 1,
	criticalFailure: 2
};

/** Trigger keys in display order with their label keys. */
const TRIGGERS = {
	turnStart: "effectAutomator.triggerTurnStart",
	turnEnd: "effectAutomator.triggerTurnEnd",
	damage: "effectAutomator.triggerDamage",
	onApplied: "effectAutomator.triggerOnApplied",
	markerApplied: "effectAutomator.triggerMarkerApplied",
	areaPlaced: "effectAutomator.triggerAreaPlaced",
	sustained: "effectAutomator.triggerSustained",
	casterTurnStart: "effectAutomator.triggerCasterTurnStart"
};

/** Affliction stage change per recovery-save outcome (Player Core p.429). */
const STAGE_DELTAS = {
	criticalSuccess: -2,
	success: -1,
	failure: 1,
	criticalFailure: 2
};

/** pf2e degree-of-success ChoiceSet values, keyed by save outcome. */
const DEGREE_VALUES = {
	criticalSuccess: "critical-success",
	success: "success",
	failure: "failure",
	criticalFailure: "critical-failure"
};

/** Outcome keys in display order with their label keys. */
const OUTCOME_LABELS = {
	criticalSuccess: "effectAutomator.critSuccess",
	success: "effectAutomator.success",
	failure: "effectAutomator.failure",
	criticalFailure: "effectAutomator.critFailure"
};

/**
 * Effect Automator.
 *
 * A generic, data-driven engine that watches trigger events on actors and, when
 * a configured "source" effect item is present, rolls a saving throw and applies
 * per-outcome effect items. Rules live in a real, editable JSON file at
 * `Data/files/effect-automations.json` (the tool's source of truth): the editor
 * window reads and writes it directly, and it can also be hand-edited (use the
 * window's "Reload from file" afterwards).
 *
 * The engine runs GM-side (it needs to roll for, and apply effects to, actors it
 * may not own — reusing the module's GM-routing pattern). A rule matches an actor
 * by checking which of their active items has the rule's `effectUuid`; if present
 * when a trigger fires, a save is rolled and the matching outcome list is applied.
 *
 * Triggers (v1): turnStart / turnEnd (pf2e.startTurn / pf2e.endTurn) and damage
 * (a `damage-taken` chat message naming the actor). Outcomes are keyed by the
 * degree of success: criticalSuccess / success / failure / criticalFailure.
 */
export class EffectAutomatorTool {
	static id = "effect-automator";
	static category = "effect-automator";
	static enabledDefault = true;

	/** Pending GM effect-apply requests, keyed by request id. */
	static _pendingGmRequests = new Map();

	/** The single open editor window instance. */
	static _window = null;

	/** Cached rules (read from the JSON file). */
	static _rules = [];

	/* -------------------------------------------- */
	/*  Lifecycle                                   */
	/* -------------------------------------------- */

	static ready() {
		game.socket.on(SOCKET_EVENT, this._onSocketMessage.bind(this));
		this._loadRules();
		// Every client: a player dropping a "markerApplied" marker on a creature
		// they don't own (an enemy) is handed to a GM instead of failing.
		Hooks.on("preCreateItem", this._onPreCreateItem.bind(this));
		// GMs drive the engine: turn start/end are GM-side, and damage-taken
		// messages are processed by the GM so it can roll/apply for any actor.
		// On Applied runs GM-side via createItem (new item on actor).
		if ( game.user.isGM ) {
			Hooks.on("pf2e.startTurn", this._onStartTurn.bind(this));
			Hooks.on("pf2e.endTurn", this._onEndTurn.bind(this));
			Hooks.on("createChatMessage", this._onChatMessage.bind(this));
			Hooks.on("createItem", this._onCreateItem.bind(this));
			// Affliction rules: stage-lock message, linked creature (e.g. the
			// Gift of Dusk shadow) placed / killed / removed.
			Hooks.on("updateItem", this._onUpdateItem.bind(this));
			Hooks.on("createToken", this._onCreateToken.bind(this));
			Hooks.on("deleteToken", this._onDeleteToken.bind(this));
			Hooks.on("updateActor", this._onUpdateActor.bind(this));
			Hooks.on("updateCombatant", this._onUpdateCombatant.bind(this));
			Hooks.on("createActiveEffect", this._onCreateActiveEffect.bind(this));
			Hooks.on(SUSTAIN_HOOK, (data) => {
				this._onSustain(data).catch((error) =>
					console.warn(`${Manager.id} | effect-automator sustain trigger failed`, error)
				);
			});
		}
		console.debug(`${Manager.id} | hooks installed`);
	}

	/* -------------------------------------------- */
	/*  Rules store (editable JSON file)            */
	/* -------------------------------------------- */

	static get RULES_BASENAME() {
		return "effect-automations.json";
	}

	/** The config lives beside the other editable configs in the module's data dir. */
	static get RULES_PATH() {
		return `${MODULE_ROOT}/data/${this.RULES_BASENAME}`;
	}

	/** The FilePicker upload target (directory) for the rules file. */
	static get RULES_TARGET() {
		return `${MODULE_ROOT}/data`;
	}

	/** Load rules from the JSON file in the module's data directory. */
	static async _loadRules() {
		this._resetPending();
		let parsed = null;
		try {
			const res = await fetch(this.RULES_PATH);
			if ( res.ok ) parsed = await res.json();
		} catch {
			parsed = null;
		}
		this._rules = Array.isArray(parsed?.rules) ? parsed.rules : [];
		for ( const rule of this._rules ) this._normalizeRule(rule);
		return this._rules;
	}

	static _normalizeRule(rule) {
		if ( !rule || typeof rule !== "object" ) return;
		rule.roll ??= { type: "reflex", dc: 20 };
		rule.roll.type ??= "reflex";
		rule.roll.dc ??= 20;
		rule.roll.useCasterDC ??= false;
		// A rule may listen to several triggers (`triggers`); the old single
		// `trigger` field is still read and kept in sync (= first trigger).
		const raw = Array.isArray(rule.triggers) && rule.triggers.length ? rule.triggers : [rule.trigger ?? "turnStart"];
		rule.triggers = [...new Set(raw.filter((t) => t in TRIGGERS))];
		if ( !rule.triggers.length ) rule.triggers = ["turnStart"];
		rule.trigger = rule.triggers[0];
		// On Applied always removes the marker
		if ( rule.triggers.includes("onApplied") ) rule.removeOnTrigger = true;
		rule.removeOnTrigger ??= false;
		// Remove this rule's earlier results (same caster) before applying new ones.
		rule.replacePrevious ??= false;
		// Remove this rule's results at the start of the caster's next turn:
		// `true` = every result, an array of uuids = only results of those items.
		rule.expireAtCasterTurn ??= false;
		// Optional group options (see _runGroup): `aura` {slug, radius} also rolls
		// for the caster's enemies around the marker bearer, `damage` {variant}
		// rolls the origin spell's damage once and applies it by save outcome,
		// `incapacitation` forces the trait onto the save, `immunity`
		// {effect, blocks: [uuids]} skips the blocked results while the creature
		// carries the immunity effect.
		rule.incapacitation ??= false;
		rule.outcomes ??= { criticalSuccess: [], success: [], failure: [], criticalFailure: [] };
		for ( const key of Object.keys(OUTCOME_LABELS) ) rule.outcomes[key] ??= [];
	}

	/**
	 * Persist the current rules to the JSON file. Uploading into the module's own
	 * folder is allowed (`.json` counts as media, so overwriting is permitted);
	 * Foundry's "uploading into a module folder" notice is suppressed.
	 */
	static async _saveRules() {
		if ( !game.user.isGM ) return;
		const payload = JSON.stringify({ rules: this._rules }, null, 2);
		const file = new File([payload], this.RULES_BASENAME, { type: "application/json" });
		try {
			await foundry.applications.apps.FilePicker.upload("data", this.RULES_TARGET, file, {}, { notify: false });
		} catch (error) {
			console.warn(`${Manager.id} | could not write ${this.RULES_PATH}`, error);
			ui.notifications.error(Manager.localize("effectAutomator.saveFailed"));
		}
	}

	static _resetPending() {
		for ( const pending of this._pendingGmRequests.values() ) clearTimeout(pending.timer);
		this._pendingGmRequests.clear();
	}

	/* -------------------------------------------- */
	/*  Rule helpers                                */
	/* -------------------------------------------- */

	static _hasTrigger(rule, trigger) {
		return Array.isArray(rule?.triggers) ? rule.triggers.includes(trigger) : rule?.trigger === trigger;
	}

	static _rule(id) {
		return this._rules.find((r) => r.id === id) ?? null;
	}

	static async _upsertRule(rule) {
		this._normalizeRule(rule);
		const index = this._rules.findIndex((r) => r.id === rule.id);
		if ( index >= 0 ) this._rules[index] = rule;
		else this._rules.push(rule);
		await this._saveRules();
		return rule;
	}

	static async _deleteRule(id) {
		this._rules = this._rules.filter((r) => r.id !== id);
		await this._saveRules();
	}

	/* -------------------------------------------- */
	/*  Trigger handlers (GM side)                  */
	/* -------------------------------------------- */

	static async _onStartTurn(combatant, encounter, userId) {
		// Collect NOW (only results that existed when the turn started), delete
		// LATER: pf2e's own expired-effect removal (EffectTracker.refresh on the
		// same encounter update) goes first, otherwise both delete the same item
		// and core logs "Item ... does not exist" for the loser. Results created
		// meanwhile (a quick Sustain) are never in the list.
		const stale = this._collectCasterResults(combatant, encounter);
		if ( stale.length ) {
			setTimeout(async () => {
				for ( const { actor, ids } of stale ) await this._safeDelete(actor, ids);
			}, EXPIRE_DELAY_MS);
		}
		await this._onTurnTrigger(combatant?.actor ?? null, "turnStart");
		await this._onCasterTurn(combatant, encounter);
	}

	/**
	 * Fallback cleanup for 1-round results: at the start of a caster's turn,
	 * delete every result of an `expireAtCasterTurn` rule that this caster
	 * caused - whether the system already marked it expired or not (pf2e's
	 * own expiry sometimes leaves "Expired" copies behind). Conditions the
	 * effect granted go with it (GrantItem cascade).
	 */
	static _collectCasterResults(combatant, encounter) {
		const out = [];
		const casterUuid = combatant?.actor?.uuid ?? null;
		if ( !casterUuid ) return out;
		// rule id -> true (every result) or the list of result uuids that expire
		const ruleIds = new Map();
		for ( const r of this._rules ) {
			if ( Array.isArray(r.expireAtCasterTurn) ) {
				if ( r.expireAtCasterTurn.length ) ruleIds.set(r.id, r.expireAtCasterTurn);
			} else if ( r.expireAtCasterTurn ) ruleIds.set(r.id, true);
		}
		if ( !ruleIds.size ) return out;
		const expires = (item) => {
			const which = ruleIds.get(item.getFlag?.(Manager.id, "automatorRule"));
			if ( !which ) return false;
			return which === true || which.some((uuid) => this._matchesSource(item, uuid));
		};
		const scene = encounter?.scene ?? canvas.scene ?? null;
		const seen = new Set();
		for ( const token of scene?.tokens ?? [] ) {
			const actor = token.actor;
			if ( !actor || seen.has(actor.uuid) ) continue;
			seen.add(actor.uuid);
			const ids = actor.items.filter((item) =>
				expires(item)
				&& item.system?.context?.origin?.actor === casterUuid
			).map((item) => item.id);
			if ( ids.length ) out.push({ actor, ids });
		}
		return out;
	}

	/**
	 * Delete items one by one, skipping ones that are already gone. pf2e's own
	 * "remove expired effects" runs at the same turn start and can delete the
	 * same effect a moment earlier - the server then rejects our request with
	 * "Item ... does not exist", which is harmless and not worth a warning.
	 */
	static async _safeDelete(actor, ids) {
		for ( const id of ids ) {
			if ( !actor.items.has(id) ) continue;
			try {
				await actor.deleteEmbeddedDocuments("Item", [id]);
			} catch (error) {
				if ( /does not exist/i.test(String(error?.message ?? error)) ) continue;
				console.warn(`${Manager.id} | could not remove ${id} from ${actor.name}`, error);
			}
		}
	}

	/**
	 * "Sustained" trigger: the first Sustain of a spell each turn re-rolls for
	 * every creature carrying the rule's marker from one of that spell's
	 * sustained areas (or for a sustained effect that is itself the marker).
	 */
	static async _onSustain(data) {
		if ( !data?.firstThisTurn ) return;
		if ( !this._rules.length ) return;
		for ( const rule of this._rules ) {
			if ( !this._hasTrigger(rule, "sustained") ) continue;
			const targets = new Map();
			for ( const region of data.regions ?? [] ) {
				const prefix = `${region.uuid}.`;
				for ( const token of region.parent?.tokens ?? [] ) {
					const actor = token.actor;
					if ( !actor || targets.has(actor.uuid) ) continue;
					const marker = actor.items.find((item) =>
						this._matchesSource(item, rule.effectUuid)
						&& String(item.getFlag?.(Manager.id, "areaOrigin") ?? "").startsWith(prefix)
					);
					if ( marker ) targets.set(actor.uuid, { actor, marker });
				}
			}
			for ( const effect of data.effects ?? [] ) {
				const actor = effect?.parent;
				if ( !actor || targets.has(actor.uuid) ) continue;
				if ( this._matchesSource(effect, rule.effectUuid) ) targets.set(actor.uuid, { actor, marker: effect });
			}
			for ( const { actor, marker } of targets.values() ) {
				console.debug(`${Manager.id} | effect-automator: "sustained" fired for ${actor.name}`);
				await this._runRule(actor, rule, marker);
			}
		}
	}

	/**
	 * Exactly one GM reacts to an item creation: the creating user when they
	 * are a GM, otherwise the active GM.
	 */
	static _isResponsible(userId) {
		const user = game.users.get(userId);
		if ( user?.isGM ) return userId === game.user.id;
		return !!game.user.isActiveGM;
	}

	static async _onEndTurn(combatant, encounter, userId) {
		await this._onTurnTrigger(combatant?.actor ?? null, "turnEnd");
	}

	/** Damage-taken messages identify the wounded actor in the speaker/flags. */
	static async _onChatMessage(message) {
		const type = message?.flags?.pf2e?.context?.type;
		if ( type !== "damage-taken" ) return;
		const actor = message.speakerActor ?? message.token?.actor ?? null;
		await this._onTurnTrigger(actor, "damage");
	}

	/** On Applied: fired when any effect item lands on an actor (createItem). GM-only. */
	static async _onCreateItem(item, options, userId) {
		if ( item?.type !== "effect" ) return;
		if ( !item.parent?.isOfType?.("character", "npc", "creature", "hazard", "familiar") ) return;
		// Only react to real actor-embedded effect copies
		const actor = item.parent;
		if ( !this._rules.length ) return;
		if ( !this._isResponsible(userId) ) return;
		await this._checkAfflictionLock(item);
		const placed = !!item.getFlag?.(Manager.id, "areaPlaced");
		for ( const rule of this._rules ) {
			const fires = this._hasTrigger(rule, "onApplied")
				|| this._hasTrigger(rule, "markerApplied")
				|| (placed && this._hasTrigger(rule, "areaPlaced"));
			if ( !fires ) continue;
			if ( !this._matchesSource(item, rule.effectUuid) ) continue;
			console.log(`${Manager.id} | effect-automator: rule ${rule.id} fired for ${actor.name} (${item.name})`);
			await this._runRule(actor, rule, item);
			// one rule per source effect; avoid double firing if duplicate UUIDs
		}
	}

	/**
	 * Client side (every user): an affliction effect is set up first (stage
	 * badge or success duration from the picked save result; a second copy of
	 * an active curse is refused). Then, as a player can't create items on
	 * actors they don't own, a "markerApplied" marker or affliction effect
	 * dropped on an enemy is cancelled here and the exact pending data is
	 * created by a GM instead (whose createItem then fires the rule).
	 */
	static _onPreCreateItem(item, data, options, userId) {
		try {
			if ( userId !== game.user.id ) return true;
			if ( item?.type !== "effect" ) return true;
			const actor = item.parent;
			if ( !actor || actor.documentName !== "Actor" ) return true;
			const afflictionRule = this._afflictionRuleFor(item);
			if ( afflictionRule && this._prepareAffliction(item, actor, afflictionRule) === false ) return false;
			if ( game.user.isGM ) return true;
			if ( actor.testUserPermission(game.user, "OWNER") ) return true;
			const routed = this._rules.some((rule) =>
				(this._hasTrigger(rule, "markerApplied") || rule.affliction) && this._matchesSource(item, rule.effectUuid)
			);
			if ( !routed ) return true;
			const source = item.toObject();
			delete source._id;
			this._requestGmApply(actor.uuid, source).then((result) => {
				if ( result?.noGm ) ui.notifications.warn(Manager.localize("effectAutomator.noGmMarker", { name: actor.name }));
				else if ( !result?.applied ) ui.notifications.warn(Manager.localize("effectAutomator.markerFailed", { name: actor.name }));
			});
			return false;
		} catch (error) {
			console.error(`${Manager.id} | effect-automator preCreateItem failed`, error);
			return true;
		}
	}

	/** Run every rule whose trigger matches and whose source effect is on `actor`. */
	static async _onTurnTrigger(actor, trigger) {
		if ( !actor ) return;
		if ( !this._rules.length ) return;
		for ( const rule of this._rules ) {
			if ( !this._hasTrigger(rule, trigger) ) continue;
			if ( !this._hasSourceEffect(actor, rule.effectUuid) ) continue;
			console.debug(`${Manager.id} | effect-automator: "${trigger}" fired for ${actor.name}`);
			await this._rollFor(actor, rule);
		}
	}

	/**
	 * Does the actor carry the rule's source effect? The embedded copy on an actor
	 * never shares the source document's UUID, so also match copies by their
	 * recorded origin (drag-drop `sourceId`, `compendiumSource`, or the module's
	 * own tags left by other tools).
	 */
	static _hasSourceEffect(actor, effectUuid) {
		if ( !effectUuid ) return false;
		return actor.items.some((item) => this._matchesSource(item, effectUuid));
	}

	/**
	 * Does the actor carry any unexpired copy of the given effect item? Blocks
	 * re-application regardless of where the existing copy came from (previous
	 * trigger, an area, or a manual drag).
	 */
	static _hasEffectCopy(actor, effectUuid) {
		if ( !effectUuid ) return false;
		return actor.items.some((item) => this._matchesSource(item, effectUuid) && !item?.isExpired);
	}

	/** Identity match between an embedded item copy and its source document. */
	static _matchesSource(item, effectUuid) {
		if ( !item || !effectUuid ) return false;
		return item.uuid === effectUuid
			|| item.getFlag?.("core", "sourceId") === effectUuid
			|| item._stats?.compendiumSource === effectUuid
			|| item.getFlag?.(Manager.id, "areaSource") === effectUuid;
	}

	/* -------------------------------------------- */
	/*  Afflictions (stages, e.g. Gift of Dusk)     */
	/* -------------------------------------------- */

	/** The affliction rule whose source effect this item is a copy of, if any. */
	static _afflictionRuleFor(item) {
		if ( item?.type !== "effect" ) return null;
		return this._rules.find((rule) => rule.affliction && this._matchesSource(item, rule.effectUuid)) ?? null;
	}

	/** Current stage = the effect's counter badge (0 = not afflicted, e.g. a success copy). */
	static _afflictionStage(item) {
		const badge = item?.system?.badge;
		if ( badge?.type !== "counter" ) return 0;
		return Number(badge.value) || 0;
	}

	/** The save result picked in the effect's degree-of-success ChoiceSet. */
	static _degreeSelection(item) {
		const degrees = Object.values(DEGREE_VALUES);
		for ( const rule of item._source?.system?.rules ?? [] ) {
			if ( rule?.key === "ChoiceSet" && degrees.includes(rule.selection) ) return rule.selection;
		}
		const picked = Object.values(item._source?.flags?.pf2e?.rulesSelections ?? {});
		return picked.find((value) => degrees.includes(value)) ?? null;
	}

	/**
	 * Before creation (creating client): failure / critical failure become the
	 * stage badge (stage 1 / 2), success gets its short duration. A creature
	 * that already carries an active copy of the curse refuses a second one
	 * (Player Core p.429: multiple exposures to a curse have no effect).
	 * Returns false to cancel the creation.
	 */
	static _prepareAffliction(item, actor, rule) {
		// A GM-routed copy was already prepared on the player's client.
		if ( item.getFlag?.(Manager.id, "afflictionReady") ) return true;
		const config = rule.affliction;
		const curse = config.name ?? item.name;
		const selection = this._degreeSelection(item);
		const initial = Number(config.initialStage?.[selection]) || 0;
		if ( initial > 0 && config.noDuplicate ) {
			const existing = actor.items.some((other) =>
				other.id !== item.id && this._matchesSource(other, rule.effectUuid) && this._afflictionStage(other) > 0
			);
			if ( existing ) {
				ui.notifications.warn(Manager.localize("effectAutomator.afflictionDuplicate", { name: actor.name, curse }));
				return false;
			}
		}
		const update = { [`flags.${Manager.id}.afflictionReady`]: true };
		if ( initial > 0 ) {
			const max = Math.max(1, Number(config.maxStage) || 1);
			update["system.badge"] = {
				type: "counter",
				value: Math.min(initial, max),
				labels: Array.from({ length: max }, (_, i) => Manager.localize("effectAutomator.afflictionStageLabel", { stage: i + 1 }))
			};
			if ( !item.system?.context?.origin?.actor ) {
				ui.notifications.warn(Manager.localize("effectAutomator.afflictionNoCaster", { name: item.name }));
			}
		} else if ( selection === "success" && config.successDuration ) {
			update["system.duration"] = {
				value: Number(config.successDuration.value) || 1,
				unit: config.successDuration.unit ?? "minutes",
				expiry: "turn-start",
				sustained: false
			};
		}
		item.updateSource(update);
		return true;
	}

	/**
	 * "Caster's turn start" trigger: one stage interval (1 round) has passed
	 * since the caster afflicted the creature, so every creature on the scene
	 * carrying a staged copy from THIS caster rolls its recovery save.
	 */
	static async _onCasterTurn(combatant, encounter) {
		const casterUuid = combatant?.actor?.uuid ?? null;
		if ( !casterUuid ) return;
		const rules = this._rules.filter((rule) => rule.affliction && this._hasTrigger(rule, "casterTurnStart"));
		if ( !rules.length ) return;
		const scene = encounter?.scene ?? canvas.scene ?? null;
		const seen = new Set();
		for ( const token of scene?.tokens ?? [] ) {
			const actor = token.actor;
			if ( !actor || seen.has(actor.uuid) ) continue;
			seen.add(actor.uuid);
			for ( const rule of rules ) {
				const marker = actor.items.find((item) =>
					this._matchesSource(item, rule.effectUuid)
					&& item.system?.context?.origin?.actor === casterUuid
					&& this._afflictionStage(item) > 0
				);
				if ( !marker ) continue;
				try {
					await this._rollAffliction(actor, rule, marker);
				} catch (error) {
					console.warn(`${Manager.id} | affliction save failed for ${actor.name}`, error);
				}
			}
		}
	}

	/** Roll the recovery save and move the stage (stops at the lock stage, ends below stage 1). */
	static async _rollAffliction(actor, rule, marker) {
		const config = rule.affliction;
		const stage = this._afflictionStage(marker);
		const lock = Number(config.lockStage) || 0;
		if ( lock && stage >= lock ) return;
		if ( AreaEffectsTool._isDowned?.(actor) ?? actor.isDead ) return;
		console.log(`${Manager.id} | effect-automator: ${config.name ?? marker.name} recovery save for ${actor.name} (stage ${stage})`);
		const result = await this._rollFor(actor, rule, marker, { collect: true });
		if ( !result?.outcome ) return;
		await this._afterDice(result.message);
		if ( !actor.items.has(marker.id) ) return;
		const next = stage + (STAGE_DELTAS[result.outcome] ?? 0);
		const curse = config.name ?? marker.name;
		if ( next < 1 ) {
			await this._safeDelete(actor, [marker.id]);
			await this._afflictionMessage(actor, Manager.localize("effectAutomator.afflictionRecovered", { name: actor.name, curse }));
			return;
		}
		const max = Math.max(1, Number(config.maxStage) || stage);
		const clamped = Math.min(next, max);
		if ( clamped !== stage ) await marker.update({ "system.badge.value": clamped });
	}

	/** GM: stage changes (automatic or a badge click) post the lock message once. */
	static async _onUpdateItem(item, change, options, userId) {
		if ( item?.type !== "effect" ) return;
		if ( foundry.utils.getProperty(change ?? {}, "system.badge.value") === undefined ) return;
		if ( !this._isResponsible(userId) ) return;
		await this._checkAfflictionLock(item);
	}

	static async _checkAfflictionLock(item) {
		const rule = this._afflictionRuleFor(item);
		const lock = Number(rule?.affliction?.lockStage) || 0;
		if ( !lock || !item.parent ) return;
		const stage = this._afflictionStage(item);
		const notified = !!item.getFlag(Manager.id, "afflictionLocked");
		try {
			if ( stage >= lock && !notified ) {
				await item.setFlag(Manager.id, "afflictionLocked", true);
				await this._postLockMessage(item.parent, rule, item, stage);
			} else if ( stage < lock && notified ) {
				await item.unsetFlag(Manager.id, "afflictionLocked");
			}
		} catch (error) {
			console.warn(`${Manager.id} | affliction lock check failed`, error);
		}
	}

	/** The creature to spawn for the effect's cast rank (highest matching minRank). */
	static _linkCreatureFor(rule, marker) {
		const links = Array.isArray(rule.affliction?.linkCreature) ? rule.affliction.linkCreature : [];
		if ( !links.length ) return null;
		const rank = this._markerRank(marker, null) ?? 1;
		const fitting = links.filter((link) => (Number(link.minRank) || 1) <= rank);
		const pool = fitting.length ? fitting : links;
		return pool.reduce((best, link) => !best || (Number(link.minRank) || 1) > (Number(best.minRank) || 1) ? link : best, null);
	}

	static _uuidName(uuid) {
		try {
			return foundry.utils.fromUuidSync(uuid)?.name ?? null;
		} catch {
			return null;
		}
	}

	static async _postLockMessage(actor, rule, marker, stage) {
		const curse = rule.affliction.name ?? marker.name;
		const link = this._linkCreatureFor(rule, marker);
		let creature = "";
		if ( link?.uuid ) {
			const doc = await foundry.utils.fromUuid(link.uuid).catch(() => null);
			creature = `@UUID[${link.uuid}]{${doc?.name ?? this._uuidName(link.uuid) ?? "creature"}}`;
		}
		const key = creature ? "effectAutomator.afflictionLockedSpawn" : "effectAutomator.afflictionLocked";
		await this._afflictionMessage(actor, Manager.localize(key, { name: actor.name, curse, stage, creature }));
	}

	static async _afflictionMessage(actor, content) {
		try {
			await ChatMessage.create({ content, speaker: ChatMessage.getSpeaker({ actor }) });
		} catch (error) {
			console.warn(`${Manager.id} | could not post affliction message`, error);
		}
	}

	/** Is this actor one of the rule's link creatures (compendium source, else same name)? */
	static _isLinkCreature(actor, links) {
		const sources = [actor._stats?.compendiumSource, actor.flags?.core?.sourceId, actor.baseActor?._stats?.compendiumSource]
			.filter(Boolean);
		for ( const link of links ) {
			if ( !link?.uuid ) continue;
			if ( sources.includes(link.uuid) ) return true;
			const name = this._uuidName(link.uuid);
			if ( name && (actor.name === name || actor.baseActor?.name === name) ) return true;
		}
		return false;
	}

	/**
	 * GM: a link creature (e.g. a Shadow) placed on a scene where a creature
	 * sits at the lock stage without a living linked creature is tied to that
	 * curse and set to Neutral (it is only friendly to the caster).
	 */
	static async _onCreateToken(tokenDoc, options, userId) {
		try {
			if ( !this._isResponsible(userId) ) return;
			const actor = tokenDoc?.actor;
			if ( !actor ) return;
			for ( const rule of this._rules ) {
				const links = rule.affliction?.linkCreature;
				if ( !Array.isArray(links) || !links.length ) continue;
				if ( !this._isLinkCreature(actor, links) ) continue;
				const marker = this._findUnlinkedLocked(tokenDoc.parent, rule, tokenDoc);
				if ( !marker ) continue;
				await marker.setFlag(Manager.id, "linkedToken", tokenDoc.uuid);
				const neutral = CONST.TOKEN_DISPOSITIONS.NEUTRAL;
				if ( tokenDoc.disposition !== neutral ) await tokenDoc.update({ disposition: neutral });
				const curse = rule.affliction.name ?? marker.name;
				console.log(`${Manager.id} | effect-automator: ${tokenDoc.name} linked to ${curse} on ${marker.parent.name}`);
				await this._afflictionMessage(marker.parent, Manager.localize("effectAutomator.afflictionLinked", {
					creature: tokenDoc.name, curse, name: marker.parent.name
				}));
				return;
			}
		} catch (error) {
			console.warn(`${Manager.id} | affliction link failed`, error);
		}
	}

	/** A lock-stage copy of the rule's effect on the scene whose linked creature is missing. */
	static _findUnlinkedLocked(scene, rule, newToken) {
		const lock = Number(rule.affliction?.lockStage) || 0;
		if ( !lock ) return null;
		const seen = new Set();
		for ( const token of scene?.tokens ?? [] ) {
			if ( token.id === newToken?.id ) continue;
			const actor = token.actor;
			if ( !actor || seen.has(actor.uuid) ) continue;
			seen.add(actor.uuid);
			const marker = actor.items.find((item) => {
				if ( !this._matchesSource(item, rule.effectUuid) || this._afflictionStage(item) < lock ) return false;
				const linked = item.getFlag(Manager.id, "linkedToken");
				if ( !linked ) return true;
				try {
					return !foundry.utils.fromUuidSync(linked);
				} catch {
					return true;
				}
			});
			if ( marker ) return marker;
		}
		return null;
	}

	/** End every affliction whose linked creature is this token (it died or was removed). */
	static async _endLinked(tokenDoc) {
		const tokenUuid = tokenDoc?.uuid;
		const scene = tokenDoc?.parent;
		if ( !tokenUuid || !scene ) return;
		const seen = new Set();
		for ( const token of scene.tokens ?? [] ) {
			const actor = token.actor;
			if ( !actor || seen.has(actor.uuid) ) continue;
			seen.add(actor.uuid);
			const markers = actor.items.filter((item) => item.getFlag?.(Manager.id, "linkedToken") === tokenUuid);
			for ( const marker of markers ) {
				const rule = this._afflictionRuleFor(marker);
				const curse = rule?.affliction?.name ?? marker.name;
				await this._safeDelete(actor, [marker.id]);
				console.log(`${Manager.id} | effect-automator: ${tokenDoc.name} is gone, ${curse} on ${actor.name} ends`);
				await this._afflictionMessage(actor, Manager.localize("effectAutomator.afflictionEnded", {
					creature: tokenDoc.name, curse, name: actor.name
				}));
			}
		}
	}

	/** Any linked creatures at all? Keeps the death hooks cheap when nothing is linked. */
	static _hasLinkRules() {
		return this._rules.some((rule) => Array.isArray(rule.affliction?.linkCreature) && rule.affliction.linkCreature.length);
	}

	static async _onDeleteToken(tokenDoc, options, userId) {
		if ( !this._hasLinkRules() || !this._isResponsible(userId) ) return;
		await this._endLinked(tokenDoc);
	}

	static _tokensOfActor(actor) {
		if ( actor?.token ) return [actor.token];
		return (actor?.getActiveTokens?.(false, true) ?? []);
	}

	/** 0 HP (or the system's Dead state) on a linked creature ends its curse. */
	static async _onUpdateActor(actor, change, options, userId) {
		if ( !this._hasLinkRules() || !this._isResponsible(userId) ) return;
		if ( !(AreaEffectsTool._isDowned?.(actor) ?? actor?.isDead) ) return;
		for ( const tokenDoc of this._tokensOfActor(actor) ) await this._endLinked(tokenDoc);
	}

	/** Marked defeated in the combat tracker. */
	static async _onUpdateCombatant(combatant, change, options, userId) {
		if ( !change?.defeated || !this._hasLinkRules() || !this._isResponsible(userId) ) return;
		if ( combatant.token ) await this._endLinked(combatant.token);
	}

	/** The Dead status applied directly to the token. */
	static async _onCreateActiveEffect(effect, options, userId) {
		if ( !this._hasLinkRules() || !this._isResponsible(userId) ) return;
		if ( !effect?.statuses?.has?.("dead") ) return;
		const actor = effect.parent;
		if ( actor?.documentName !== "Actor" ) return;
		for ( const tokenDoc of this._tokensOfActor(actor) ) await this._endLinked(tokenDoc);
	}

	/* -------------------------------------------- */
	/*  Rolling                                     */
	/* -------------------------------------------- */

	/** Single-creature rules roll as before; rules with an aura or damage run as a group. */
	static async _runRule(actor, rule, triggerItem = null) {
		if ( rule.aura || rule.damage ) return this._runGroup(actor, rule, triggerItem);
		return this._rollFor(actor, rule, triggerItem);
	}

	/**
	 * `opts.collect`: don't apply outcomes, return `{outcome, message}` instead.
	 * `opts.dc` / `opts.incapItem` skip their lookups (group runs resolve them once).
	 */
	static async _rollFor(actor, rule, triggerItem = null, opts = {}) {
		const saveType = rule.roll?.type ?? "reflex";
		const statistic = actor.saves?.[saveType] ?? actor.getStatistic?.(saveType);
		if ( !statistic ) {
			console.warn(`${Manager.id} | actor ${actor.name} has no ${saveType} save`);
			return null;
		}
		let dc = opts.dc ?? null;
		if ( dc != null ) {
			// resolved by the caller
		} else if ( rule.roll?.useCasterDC ) {
			dc = await this._resolveCasterDC(actor, rule, triggerItem);
			if ( dc == null ) {
				const msg = Manager.localize("effectAutomator.noCasterDC");
				console.warn(`${Manager.id} | ${msg} (${actor.name})`);
				ui.notifications.warn(msg);
				return null;
			}
		} else {
			dc = Math.max(0, Number(rule.roll?.dc) || 0);
		}
		// Let the SYSTEM apply incapacitation natively (Statistic.roll turns the
		// `incapacitation` roll option into a dosAdjustment: saves get one degree
		// better when the target's level exceeds twice the spell's rank). The chat
		// card is then fully native and the callback outcome is already adjusted,
		// so no message patching is needed at all.
		let incapItem = null;
		if ( opts.incapItem !== undefined ) incapItem = opts.incapItem;
		else {
			try {
				incapItem = await this._resolveIncapItem(actor, rule, triggerItem);
			} catch {}
		}
		// Explainer notes, rendered by the system inside the card (bard-helper
		// pattern: notes with outcome selectors). Only attached when the bump
		// will actually apply (same condition the system uses), so the text
		// never claims an adjustment that didn't happen. Matched against the
		// ADJUSTED outcome: adjusted Failure/Success can only come from a bump,
		// so their text names the original degree; Critical Success may also be
		// natural, so its text stays generic.
		let incapNotes = [];
		if ( incapItem ) {
			const spellRank = Number(incapItem.rank ?? incapItem.system?.location?.heightenedLevel ?? incapItem.system?.level?.value ?? 0) || 0;
			const targetLevel = Number(actor.level ?? actor.system?.details?.level?.value ?? 0) || 0;
			if ( targetLevel > spellRank * 2 ) {
				const detail = Manager.localize("effectAutomator.incapNoteDetail", { target: targetLevel, rank: spellRank });
				incapNotes = [
					{ outcome: ["failure"], selector: "", text: `${Manager.localize("effectAutomator.incapNoteRaised", { from: Manager.localize("effectAutomator.critFailure") })} ${detail}` },
					{ outcome: ["success"], selector: "", text: `${Manager.localize("effectAutomator.incapNoteRaised", { from: Manager.localize("effectAutomator.failure") })} ${detail}` },
					{ outcome: ["criticalSuccess"], selector: "", text: `${Manager.localize("effectAutomator.incapNoteApplies")} ${detail}` }
				];
			}
		}
		const incapParams = incapItem
			? { item: incapItem, extraRollOptions: ["incapacitation"], traits: ["incapacitation"], ...(incapNotes.length ? { extraRollNotes: incapNotes } : {}) }
			: {};
		let result = null;
		try {
			await statistic.roll({
				dc: { value: dc },
				skipDialog: true,
				...incapParams,
				callback: async (roll, outcome, message) => {
					if ( opts.collect ) {
						result = { outcome: outcome ?? null, message: message ?? null };
						return;
					}
					this._applyOutcome(actor, rule, outcome, triggerItem).catch((error) =>
						console.warn(`${Manager.id} | could not apply outcome for ${actor.name}`, error)
					);
				}
			});
		} catch (error) {
			console.warn(`${Manager.id} | could not roll ${saveType} for ${actor.name}`, error);
		}
		return result;
	}

	/* -------------------------------------------- */
	/*  Group runs (aura targets + spell damage)    */
	/* -------------------------------------------- */

	/**
	 * Group run for a marker bearer (e.g. Cinder Swarm): the bearer plus, with
	 * `rule.aura`, every enemy of the caster inside the bearer's aura. Order
	 * (user rule): every save first, then the outcome effects, then ONE damage
	 * roll applied to each creature by its save - damage last, so a creature
	 * that dies from it never has anything else done to it. Nothing is hidden:
	 * save cards, the damage card and the damage-taken cards all stay in chat.
	 */
	static async _runGroup(bearer, rule, marker) {
		marker ??= bearer.items.find((item) => this._matchesSource(item, rule.effectUuid)) ?? null;
		if ( !marker ) return;
		const casterUuid = marker.system?.context?.origin?.actor ?? null;
		const caster = casterUuid ? await foundry.utils.fromUuid(casterUuid).catch(() => null) : null;
		if ( !caster ) {
			ui.notifications.warn(Manager.localize("effectAutomator.noCaster", { name: marker.name }));
			return;
		}
		const dc = rule.roll?.useCasterDC
			? await this._resolveCasterDC(bearer, rule, marker)
			: Math.max(0, Number(rule.roll?.dc) || 0);
		if ( dc == null ) {
			ui.notifications.warn(Manager.localize("effectAutomator.noCasterDC"));
			return;
		}
		const spell = await this._originSpell(marker);
		const castRank = this._markerRank(marker, spell);
		const variant = this._spellVariant(spell, rule.damage?.variant ?? null, castRank);
		let incapItem = null;
		if ( rule.incapacitation && variant ) incapItem = variant;
		else {
			try {
				incapItem = await this._resolveIncapItem(bearer, rule, marker);
			} catch {}
		}

		const targets = this._groupTargets(bearer, rule, caster);
		if ( !targets.length ) return;
		console.log(`${Manager.id} | effect-automator: ${marker.name} - DC ${dc}, rank ${castRank ?? "?"}, targets: ${targets.map((t) => t.actor.name).join(", ")}`);

		// Immunity is judged BEFORE this run, so the immunity a failure grants
		// now never blocks its own result.
		const immuneUuid = rule.immunity?.effect ?? null;
		const blocked = new Set(rule.immunity?.blocks ?? []);
		for ( const target of targets ) target.immune = !!immuneUuid && this._hasEffectCopy(target.actor, immuneUuid);

		// 1) Saves - all rolled at once, then ONE wait for every Dice So Nice
		// animation (the waits run side by side, so at most one timeout in total).
		const saves = await Promise.all(targets.map((target) =>
			this._rollFor(target.actor, rule, marker, { collect: true, dc, incapItem })
		));
		targets.forEach((target, i) => { target.outcome = saves[i]?.outcome ?? null; });
		await Promise.all(saves.map((result) => this._afterDice(result?.message)));

		// 2) Outcome effects
		for ( const target of targets ) {
			if ( !target.outcome ) continue;
			const exclude = target.immune ? blocked : null;
			try {
				await this._applyOutcome(target.actor, rule, target.outcome, marker, { exclude });
			} catch (error) {
				console.warn(`${Manager.id} | could not apply outcome for ${target.actor.name}`, error);
			}
		}

		// 3) Damage, last
		if ( !rule.damage ) return;
		const hurt = targets.filter((t) => (DAMAGE_MULTIPLIERS[t.outcome] ?? 0) > 0);
		if ( !hurt.length ) return;
		if ( !variant ) {
			ui.notifications.warn(Manager.localize("effectAutomator.noSpell", { name: marker.name }));
			return;
		}
		const rolled = await this._rollSpellDamage(variant);
		if ( !rolled?.roll ) return;
		await this._afterDice(rolled.message);
		for ( const target of hurt ) {
			try {
				await this._applySpellDamage(target, rolled, variant, caster);
			} catch (error) {
				console.warn(`${Manager.id} | could not apply damage to ${target.actor.name}`, error);
			}
		}
	}

	/** The caster's spell behind a marker (its context origin item). */
	static async _originSpell(marker) {
		const uuid = marker.system?.context?.origin?.item ?? null;
		if ( !uuid ) return null;
		const doc = await foundry.utils.fromUuid(uuid).catch(() => null);
		return doc?.isOfType?.("spell") ? doc : null;
	}

	/** Cast rank: our flag, else the effect level (chat-card drags set it to the cast rank). */
	static _markerRank(marker, spell) {
		for ( const raw of [marker.getFlag?.(Manager.id, "castRank"), marker.system?.level?.value, spell?.rank] ) {
			const rank = Number(raw);
			if ( Number.isInteger(rank) && rank > 0 ) return rank;
		}
		return null;
	}

	/**
	 * Load the spell at the cast rank with the named variant overlay (matched
	 * against overlay names like "Cinder Swarm (Fire Ants)"). Falls back to the
	 * plain spell at that rank.
	 */
	static _spellVariant(spell, variantName, castRank) {
		if ( !spell ) return null;
		const overlays = Object.entries(spell._source?.system?.overlays ?? {});
		const wanted = variantName ? String(variantName).toLowerCase() : null;
		const match = wanted
			? overlays.find(([, data]) => {
				const name = String(data?.name ?? "").toLowerCase();
				return name === wanted || name.includes(`(${wanted})`) || name.endsWith(wanted);
			})
			: null;
		if ( wanted && !match ) console.warn(`${Manager.id} | ${spell.name} has no "${variantName}" variant`);
		const options = {};
		if ( castRank ) options.castRank = castRank;
		if ( match ) options.overlayIds = [match[1]?._id ?? match[0]];
		try {
			return (Object.keys(options).length ? spell.loadVariant(options) : null) ?? spell;
		} catch (error) {
			console.warn(`${Manager.id} | could not load ${spell.name} variant`, error);
			return spell;
		}
	}

	/** Who the group run affects: the bearer and (with `rule.aura`) the caster's enemies in the aura. */
	static _groupTargets(bearer, rule, caster) {
		const out = [];
		const downed = (actor) => AreaEffectsTool._isDowned?.(actor) ?? !!actor?.isDead;
		const bearerToken = this._tokenOf(bearer);
		if ( !downed(bearer) ) out.push({ actor: bearer, token: bearerToken });
		if ( !rule.aura || !bearerToken ) return out;
		const aura = rule.aura.slug ? bearerToken.auras?.get?.(rule.aura.slug) ?? null : null;
		const radius = Number(rule.aura.radius) || 5;
		const seen = new Set([bearer.uuid]);
		for ( const tokenDoc of bearerToken.parent?.tokens ?? [] ) {
			const actor = tokenDoc.actor;
			if ( !actor || seen.has(actor.uuid) ) continue;
			if ( tokenDoc.id === bearerToken.id ) continue;
			if ( !actor.isOfType?.("creature") ) continue;
			if ( downed(actor) ) continue;
			if ( !actor.isEnemyOf?.(caster) ) continue;
			let inside = false;
			if ( aura?.containsToken ) inside = aura.containsToken(tokenDoc);
			else if ( bearerToken.object && tokenDoc.object ) inside = bearerToken.object.distanceTo(tokenDoc.object) <= radius;
			if ( !inside ) continue;
			seen.add(actor.uuid);
			out.push({ actor, token: tokenDoc });
		}
		return out;
	}

	/** The bearer's token: its own (unlinked) token, else one on the viewed scene, else any. */
	static _tokenOf(actor) {
		if ( actor.token ) return actor.token;
		const tokens = actor.getActiveTokens?.(false, true) ?? [];
		return tokens.find((t) => t.parent?.id === canvas?.scene?.id) ?? tokens[0] ?? null;
	}

	/**
	 * Roll the spell's damage once with the system's own roll (native card,
	 * dialogs hidden). The GM's own targets are hidden for that call so the
	 * card isn't tied to whatever the GM happened to target.
	 */
	static async _rollSpellDamage(variant) {
		const settings = game.user.flags?.pf2e?.settings;
		const prevDamage = settings?.showDamageDialogs;
		const event = new MouseEvent("click", { shiftKey: false, ctrlKey: false, metaKey: false, altKey: false });
		const started = Date.now();
		let pending;
		try {
			if ( settings ) settings.showDamageDialogs = false;
			const hadOwn = Object.prototype.hasOwnProperty.call(game.user, "targets");
			const realTargets = game.user.targets;
			Object.defineProperty(game.user, "targets", { value: new Set(), configurable: true, writable: true });
			try {
				// rollDamage reads the targets synchronously before its first await.
				pending = variant.rollDamage(event);
			} finally {
				delete game.user.targets;
				if ( hadOwn ) Object.defineProperty(game.user, "targets", { value: realTargets, configurable: true, writable: true });
			}
			const roll = await pending;
			if ( !roll ) return null;
			const message = game.messages.contents.findLast((m) =>
				m.flags?.pf2e?.context?.type === "damage-roll"
				&& (m.timestamp ?? 0) >= started - 1000
				&& m.flags?.pf2e?.origin?.uuid === variant.uuid
			) ?? null;
			return { roll: message?.rolls?.at(-1) ?? roll, message };
		} catch (error) {
			console.warn(`${Manager.id} | could not roll damage for ${variant.name}`, error);
			return null;
		} finally {
			if ( settings && prevDamage !== undefined ) settings.showDamageDialogs = prevDamage;
		}
	}

	/**
	 * Apply the shared roll to one creature, scaled by its save (port of the
	 * chat card's apply buttons, pf2e `applyDamageFromMessage`: the same
	 * `alter(multiplier)` and roll options, so IWR and persistent damage
	 * behave exactly like clicking Half / Full / Double on the card).
	 */
	static async _applySpellDamage(target, rolled, variant, caster) {
		const multiplier = DAMAGE_MULTIPLIERS[target.outcome] ?? 0;
		if ( multiplier <= 0 ) return;
		const { roll, message } = rolled;
		const damage = multiplier === 1 ? roll : roll.alter(multiplier, 0);
		const context = message?.flags?.pf2e?.context ?? {};
		const options = [...(context.options ?? [])];
		const originOptions = options.filter((o) => o.startsWith("self:")).map((o) => o.replace(/^self\b/, "origin"));
		const actor = target.actor;
		const rollOptions = new Set([
			...options.filter((o) => !/^(?:self|target)(?::|$)/.test(o)),
			...originOptions,
			...actor.getSelfRollOptions()
		]);
		if ( actor.alliance && caster?.alliance ) rollOptions.add(`origin:${actor.alliance === caster.alliance ? "ally" : "enemy"}`);
		const result = actor.applyDamage({
			damage,
			token: target.token,
			item: message?.item ?? variant,
			skipIWR: false,
			rollOptions,
			outcome: context.outcome ?? null
		});
		await result;
	}

	/** Wait for a Dice So Nice animation on a message (bounded). */
	static async _afterDice(message) {
		const dsn = game.dice3d;
		if ( !message?.id || typeof dsn?.waitFor3DAnimationByMessageID !== "function" ) return;
		await Promise.race([
			dsn.waitFor3DAnimationByMessageID(message.id).catch(() => null),
			new Promise((resolve) => setTimeout(resolve, DICE_TIMEOUT_MS))
		]);
	}

	/**
	 * Resolve the source item for incapacitation handling: the cast spell behind
	 * the triggering marker (its heightening-aware `rank` sets the system's
	 * `2 x rank` threshold), falling back to a spell looked up by effect name.
	 * Returns null when nothing with the incapacitation trait applies.
	 */
	static async _resolveIncapItem(targetActor, rule, triggerItem) {
		const hasIncap = (doc) => !!doc?.system?.traits?.value?.includes?.("incapacitation");
		const effectItem = triggerItem ?? targetActor.items.find((item) => this._matchesSource(item, rule.effectUuid)) ?? null;
		const originItemUuid = effectItem?.flags?.pf2e?.origin ?? effectItem?.system?.context?.origin?.item ?? null;
		if ( originItemUuid ) {
			try {
				const maybe = await foundry.utils.fromUuid(originItemUuid).catch(() => null);
				if ( maybe && hasIncap(maybe) ) return maybe;
			} catch {}
			try {
				const maybe = foundry.utils.fromUuidSync(originItemUuid);
				if ( maybe && hasIncap(maybe) ) return maybe;
			} catch {}
		}
		if ( rule.effectUuid ) {
			try {
				const effDoc = await foundry.utils.fromUuid(rule.effectUuid).catch(() => null);
				if ( effDoc?.name?.startsWith("Spell Effect: ") ) {
					const spellName = effDoc.name.replace(/^Spell Effect:\s*/, "").replace(/\s*\(.*\)\s*$/, "").trim();
					const worldSpell = game.items.find((i) => i.isOfType?.("spell") && i.name === spellName) ?? null;
					if ( worldSpell && hasIncap(worldSpell) ) return worldSpell;
					const pack = game.packs.get("pf2e.spells-srd");
					if ( pack ) {
						try {
							const index = await pack.getIndex();
							const entry = index.find((e) => e.name === spellName);
							if ( entry ) {
								const spell = await pack.getDocument(entry._id).catch(() => null);
								if ( spell && hasIncap(spell) ) return spell;
							}
						} catch {}
					}
				}
			} catch {}
		}
		return null;
	}

	/** Resolve caster's DC correctly: specific spellcasting entry that can cast the spell, else highest spell DC, else classOrSpell. */
	static async _resolveCasterDC(targetActor, rule, triggerItem) {
		try {
			// Find the embedded effect copy (triggerItem for onApplied, else any matching marker)
			let effectItem = triggerItem;
			if ( !effectItem ) effectItem = targetActor.items.find((item) => this._matchesSource(item, rule.effectUuid)) ?? null;
			const originActorUuid = effectItem?.system?.context?.origin?.actor ?? null;
			if ( !originActorUuid ) return null;
			const caster = await foundry.utils.fromUuid(originActorUuid).catch(() => null);
			if ( !caster ) return null;

			// Try to resolve the spell document (effect's origin spell)
			let spell = null;
			const originItemUuid = effectItem?.flags?.pf2e?.origin ?? effectItem?.system?.context?.origin?.item ?? null;
			if ( originItemUuid ) {
				try { const maybe = await foundry.utils.fromUuid(originItemUuid).catch(() => null); if ( maybe?.isOfType?.("spell") ) spell = maybe; } catch {}
			}
			if ( !spell ) {
				try { const maybe = await foundry.utils.fromUuid(rule.effectUuid).catch(() => null); if ( maybe?.isOfType?.("spell") ) spell = maybe; } catch {}
				// effectUuid points at an effect, not a spell — try lookup by effect name -> spell name
				if ( !spell && rule.effectUuid ) {
					try {
						const effDoc = await foundry.utils.fromUuid(rule.effectUuid).catch(() => null);
						if ( effDoc?.name?.startsWith("Spell Effect: ") ) {
							const spellName = effDoc.name.replace(/^Spell Effect:\s*/, "").replace(/\s*\(.*\)\s*$/, "").trim();
							// fall through to no spell — highest spell DC will be used
						}
					} catch {}
				}
			}

			// 1) Direct entry by location
			if ( spell?.system?.location?.value ) {
				const byLocation = caster.spellcasting?.get?.(spell.system.location.value) ?? null;
				if ( byLocation?.statistic?.dc?.value ) return byLocation.statistic.dc.value;
			}
			// 2) Best entry that canCast this spell (handles heightening / tradition filtering) pf2e.mjs:32585
			if ( spell && caster.spellcasting ) {
				const best = [...caster.spellcasting].filter((e) => !!e.statistic && typeof e.canCast === "function" && e.canCast(spell, { origin: effectItem })).reduce((best, entry) => !best || entry.statistic.dc.value > best.statistic.dc.value ? entry : best, null);
				if ( best?.statistic?.dc?.value ) return best.statistic.dc.value;
				// Fallback: filter by tradition
				const trad = spell.system?.traits?.traditions?.[0] ?? spell.traditions?.first?.() ?? null;
				if ( trad ) {
					const byTrad = caster.getStatistic?.(trad);
					if ( byTrad?.dc?.value ) return byTrad.dc.value;
				}
			}
			// 3) Highest spell DC pf2e.mjs:32560
			const spellDC = caster.getStatistic?.("spell-dc");
			if ( spellDC?.dc?.value ) return spellDC.dc.value;
			if ( caster.system?.attributes?.spellDC?.value ) return caster.system.attributes.spellDC.value;
			// 4) classOrSpell / classDC pf2e.mjs:33325:52691
			const classSpell = caster.getStatistic?.("class-spell");
			if ( classSpell?.dc?.value ) return classSpell.dc.value;
			if ( caster.system?.attributes?.classOrSpellDC?.value ) return caster.system.attributes.classOrSpellDC.value;
			if ( caster.system?.attributes?.classDC?.value ) return caster.system.attributes.classDC.value;
			return null;
		} catch (error) {
			console.warn(`${Manager.id} | _resolveCasterDC failed`, error);
			return null;
		}
	}

	/** Apply the configured effect items for a degree-of-success outcome. */
	static async _applyOutcome(actor, rule, outcome, triggerItem = null, opts = {}) {
		const exclude = opts.exclude ?? null;
		const effects = (rule.outcomes?.[outcome] ?? []).filter((uuid) => !exclude?.has(uuid));
		// Resolve origin from the triggering marker (for sustain reminder + caster tracking)
		let originActorUuid = null;
		let originItemUuid = null;
		let castRank = null;
		let choices = null;
		try {
			const marker = triggerItem ?? actor.items.find((item) => this._matchesSource(item, rule.effectUuid)) ?? null;
			if ( marker ) {
				originActorUuid = marker.system?.context?.origin?.actor ?? null;
				originItemUuid = marker.system?.context?.origin?.item ?? marker.flags?.pf2e?.origin ?? null;
				const rank = Number(marker.getFlag?.(Manager.id, "castRank") ?? marker.system?.context?.origin?.castRank);
				if ( Number.isInteger(rank) && rank > 0 ) castRank = rank;
				choices = marker.getFlag?.(Manager.id, "areaChoices") ?? null;
				// Fallback: region's pf2e origin item uuid already stored as originItemUuid
				if ( !originActorUuid && marker.getFlag?.(Manager.id, "areaOrigin") ) {
					// Try to infer from marker's own areaSource? no
				}
			}
		} catch {}
		// A new result replaces this rule's previous one from the same caster
		// (e.g. Circle of Weakness re-rolled on Sustain), even when the new
		// outcome applies nothing (critical success).
		if ( rule.replacePrevious ) await this._removePreviousResults(actor, rule, originActorUuid);
		if ( !effects.length ) {
			// Still remove marker even if no outcome effects (onApplied with just removal)
			if ( rule.removeOnTrigger ) {
				const marker = triggerItem ?? actor.items.find((item) => this._matchesSource(item, rule.effectUuid));
				if ( marker ) await this._removeFromActor(actor, marker);
			}
			return;
		}
		for ( const uuid of effects ) {
			if ( !rule.replacePrevious && this._hasEffectCopy(actor, uuid) ) continue;
			const item = await foundry.utils.fromUuid(uuid).catch(() => null);
			if ( !item ) continue;
			await this._applyToActor(actor, item, rule.id, { originActorUuid, originItemUuid, castRank, outcome, choices });
		}
		if ( rule.removeOnTrigger ) {
			const marker = triggerItem ?? actor.items.find((item) => this._matchesSource(item, rule.effectUuid));
			if ( marker ) await this._removeFromActor(actor, marker);
		}
	}

	/* -------------------------------------------- */
	/*  Effect apply / remove (GM routed)           */
	/* -------------------------------------------- */

	/** Delete this rule's earlier results on the actor (only the same caster's). */
	static async _removePreviousResults(actor, rule, originActorUuid) {
		const old = actor.items.filter((item) =>
			item.getFlag?.(Manager.id, "automatorRule") === rule.id
			&& (!originActorUuid || item.system?.context?.origin?.actor === originActorUuid)
		);
		if ( !old.length ) return;
		if ( actor.testUserPermission(game.user, "OWNER") ) {
			await this._safeDelete(actor, old.map((item) => item.id));
		} else {
			for ( const item of old ) await this._removeFromActor(actor, item);
		}
	}

	/**
	 * Pre-fill the effect's ChoiceSet rules so the system never prompts: a
	 * ChoiceSet whose `flag` matches a choice picked for the area (e.g.
	 * `energyType`) takes that value; a degree-of-success ChoiceSet takes the
	 * save outcome. pf2e skips its prompt when the rule source already holds a
	 * valid `selection` (ChoiceSetRuleElement#preCreate).
	 */
	static _preselectChoices(source, outcome, choices) {
		const degree = DEGREE_VALUES[outcome] ?? null;
		const tail = (label) => String(label ?? "").split(".").pop().replace(/[^a-z]/gi, "").toLowerCase();
		for ( const rule of source.system?.rules ?? [] ) {
			if ( rule?.key !== "ChoiceSet" ) continue;
			if ( rule.selection !== undefined && rule.selection !== null ) continue;
			const list = Array.isArray(rule.choices) ? rule.choices : null;
			const flag = typeof rule.flag === "string" && rule.flag ? rule.flag : null;
			if ( flag && choices && choices[flag] != null ) {
				const value = choices[flag];
				if ( !list || list.some((c) => String(c?.value) === String(value)) ) {
					rule.selection = value;
					continue;
				}
			}
			if ( !list || !degree ) continue;
			const degreeValues = Object.values(DEGREE_VALUES);
			const isDegreeSet = list.length > 0 && list.every((c) =>
				degreeValues.includes(String(c?.value)) || /degree/i.test(String(c?.label ?? ""))
			);
			if ( !isDegreeSet ) continue;
			const hit = list.find((c) => String(c?.value) === degree)
				?? list.find((c) => tail(c?.label) === outcome.toLowerCase());
			if ( hit ) rule.selection = hit.value;
		}
	}

	static async _applyToActor(actor, effectItem, ruleId, origin = {}) {
		const source = foundry.utils.mergeObject(effectItem.toObject(), {
			_id: null,
			flags: {
				[Manager.id]: { ...(effectItem.flags?.[Manager.id] ?? {}), automatorRule: ruleId }
			}
		}, { overwrite: false });
		// Propagate caster origin so Sustain Reminder can map sustained effects back to caster
		const originActorUuid = origin?.originActorUuid ?? null;
		const originItemUuid = origin?.originItemUuid ?? null;
		if ( originActorUuid || originItemUuid ) {
			source.system ??= {};
			source.system.context ??= {};
			source.system.context.origin ??= {};
			if ( originActorUuid ) source.system.context.origin.actor = originActorUuid;
			if ( originItemUuid ) source.system.context.origin.item = originItemUuid;
		}
		// Heightening: the effect's level is the cast rank (formulas like
		// ceil(@item.level/2) scale with it), recorded on the origin too.
		const castRank = Number(origin?.castRank);
		if ( effectItem.type === "effect" && Number.isInteger(castRank) && castRank > 0 ) {
			source.system ??= {};
			source.system.level = { ...(source.system.level ?? {}), value: castRank };
			source.system.context ??= {};
			source.system.context.origin ??= {};
			source.system.context.origin.castRank = castRank;
		}
		this._preselectChoices(source, origin?.outcome ?? null, origin?.choices ?? null);
		if ( actor.testUserPermission(game.user, "OWNER") ) {
			await actor.createEmbeddedDocuments("Item", [source]);
		} else {
			await this._requestGmApply(actor.uuid, source);
		}
	}

	static async _removeFromActor(actor, item) {
		if ( actor.testUserPermission(game.user, "OWNER") ) {
			await actor.deleteEmbeddedDocuments("Item", [item.id]);
		} else {
			await this._requestGmApply(actor.uuid, null, item.id);
		}
	}

	/** Ask a connected GM to apply/remove an effect (GMs have universal ownership). */
	static _requestGmApply(actorUuid, source, deleteId = null) {
		return new Promise((resolve) => {
			const gm = game.users.find((user) => user.isGM && user.active);
			if ( !gm ) {
				resolve({ applied: 0, failed: 1, noGm: true });
				return;
			}
			const requestId = foundry.utils.randomID();
			const timer = setTimeout(() => {
				this._pendingGmRequests.delete(requestId);
				resolve({ applied: 0, failed: 1, timeout: true });
			}, GM_RESPONSE_TIMEOUT_MS);
			this._pendingGmRequests.set(requestId, { resolve, timer });
			game.socket.emit(SOCKET_EVENT, {
				action: SOCKET_APPLY_REQUEST,
				requestId,
				actorUuid,
				source,
				deleteId
			}, { recipients: [gm.id] });
		});
	}

	/* -------------------------------------------- */
	/*  Socket handling                             */
	/* -------------------------------------------- */

	static _onSocketMessage(data, userId) {
		try {
			if ( !data?.action ) return;
			if ( data.action === SOCKET_APPLY_REQUEST ) {
				if ( !game.user.isGM ) return;
				this._handleGmApply(data, userId).catch((error) =>
					console.error(`${Manager.id} | GM effect-automator apply failed`, error)
				);
			} else if ( data.action === SOCKET_APPLY_RESULT ) {
				this._handleGmApplyResult(data);
			}
		} catch (error) {
			console.error(`${Manager.id} | effect-automator socket handler failed`, error);
		}
	}

	/** GM-only: create or delete the requested item on the actor and report back. */
	static async _handleGmApply(data, userId) {
		const { requestId, actorUuid, source, deleteId } = data;
		let ok = false;
		try {
			const actor = actorUuid ? await foundry.utils.fromUuid(actorUuid) : null;
			if ( actor ) {
				if ( source ) await actor.createEmbeddedDocuments("Item", [source]);
				else if ( deleteId ) await actor.deleteEmbeddedDocuments("Item", [deleteId]);
				ok = true;
			}
		} catch (error) {
			console.warn(`${Manager.id} | GM could not apply effect (${actorUuid})`, error);
		}
		game.socket.emit(SOCKET_EVENT, { action: SOCKET_APPLY_RESULT, requestId, ok }, { recipients: [userId] });
	}

	static _handleGmApplyResult(data) {
		const pending = this._pendingGmRequests.get(data?.requestId);
		if ( !pending ) return;
		clearTimeout(pending.timer);
		this._pendingGmRequests.delete(data.requestId);
		pending.resolve({ applied: data.ok ? 1 : 0, failed: data.ok ? 0 : 1 });
	}

	/* -------------------------------------------- */
	/*  Effect search (reuse AreaEffects)           */
	/* -------------------------------------------- */

	static async _searchEffects(query) {
		return AreaEffectsTool._searchEffects(query);
	}

	static _displayName(uuid) {
		if ( !uuid ) return "";
		try {
			const doc = foundry.utils.fromUuidSync(uuid);
			return doc?.name ?? uuid;
		} catch {
			return uuid;
		}
	}

	/* -------------------------------------------- */
	/*  Window management                           */
	/* -------------------------------------------- */

	static _openWindow() {
		if ( !this._window ) this._window = new EffectAutomatorWindow();
		this._window.render({ force: true }).catch((error) =>
			console.warn(`${Manager.id} | could not open the effect automator`, error)
		);
	}

	static _closeWindow() {
		if ( this._window ) {
			this._window.close().catch(() => null);
			this._window = null;
		}
	}

	static _toggleWindow() {
		if ( this._window?.rendered ) this._closeWindow();
		else this._openWindow();
	}

	static _renderWindow() {
		if ( this._window?.rendered ) {
			this._window.render().catch((error) =>
				console.warn(`${Manager.id} | could not re-render the effect automator`, error)
			);
		}
	}

	/* -------------------------------------------- */
	/*  Context                                     */
	/* -------------------------------------------- */

	static _context() {
		const rules = this._rules.map((rule) => ({
			id: rule.id,
			effectName: this._displayName(rule.effectUuid),
			effectUuid: rule.effectUuid,
			trigger: (rule.triggers ?? [rule.trigger]).map((t) => Manager.localize(TRIGGERS[t] ?? t)).join(", "),
			replacePrevious: !!rule.replacePrevious,
			expireAtCasterTurn: !!rule.expireAtCasterTurn,
			rollSummary: rule.roll?.useCasterDC
				? `${rule.roll?.type ?? "reflex"} (${Manager.localize("effectAutomator.casterDCShort")})`
				: `${rule.roll?.type ?? "reflex"} (DC ${Number(rule.roll?.dc) || 0})`,
			removeOnTrigger: !!rule.removeOnTrigger,
			useCasterDC: !!rule.roll?.useCasterDC,
			outcomes: this._outcomeSummary(rule)
		}));
		return {
			rules,
			i18n: (key) => Manager.localize(`effectAutomator.${key}`)
		};
	}

	static _outcomeSummary(rule) {
		const keys = ["criticalSuccess", "success", "failure", "criticalFailure"];
		const parts = [];
		for ( const key of keys ) {
			const list = rule.outcomes?.[key] ?? [];
			if ( list.length ) parts.push(`${this._displayName(list[0])}${list.length > 1 ? ` +${list.length - 1}` : ""}`);
		}
		return parts.join(", ") || Manager.localize("effectAutomator.none");
	}
}

/* -------------------------------------------- */
/*  Window                                      */
/* -------------------------------------------- */

class EffectAutomatorWindow extends rememberWindowPosition(
	foundry.applications.api.HandlebarsApplicationMixin(
		foundry.applications.api.ApplicationV2
	)
) {
	static DEFAULT_OPTIONS = {
		id: "effect-automator",
		classes: ["vibe-effect-automator"],
		position: { width: 640 },
		window: {
			icon: "fa-solid fa-robot",
			resizable: true,
			minimizable: true
		},
		actions: {
			edit(event, target) { this._startEdit(target?.dataset?.id); },
			remove(event, target) { this._deleteRule(target?.dataset?.id); },
			pickSource() { this._pickSource(); },
			outcomeAdd(event, target) { this._pickOutcome(target?.dataset?.key); },
			outcomeRemove(event, target) { this._removeOutcome(target?.dataset?.key, target?.dataset?.index); },
			save() { this._save(); },
			resetForm() { this._resetForm(); }
		}
	};

	static PARTS = {
		body: { template: `${MODULE_ROOT}/templates/effect-automator.hbs`, root: true }
	};

	/** Current rule being edited (persists across renders). */
	_draft = null;

	get title() {
		return Manager.localize("effectAutomator.title");
	}

	_prepareContext(options) {
		const base = EffectAutomatorTool._context();
		const draft = this._prepareDraft(this._draft);
		const active = draft?.triggers ?? (draft?.trigger ? [draft.trigger] : []);
		const isOnApplied = active.includes("onApplied");
		return {
			...base,
			draft,
			editing: !!this._draft?.id,
			isOnApplied,
			triggers: Object.entries(TRIGGERS).map(([value, key]) => ({
				value,
				label: Manager.localize(key),
				checked: active.includes(value)
			})),
			outcomeRows: [
				{ outcomes: this._outcomeRow(["criticalSuccess", "success"], draft) },
				{ outcomes: this._outcomeRow(["failure", "criticalFailure"], draft) }
			]
		};
	}

	/** Build the renderable outcome columns for one row of the editor. */
	_outcomeRow(keys, draft) {
		return keys.map((key) => ({
			key,
			label: Manager.localize(OUTCOME_LABELS[key]),
			effects: draft?.outcomes?.[key] ?? []
		}));
	}

	/** Enrich the draft with readable outcome effect lists for the template. */
	_prepareDraft(draft) {
		if ( !draft ) return null;
		const outcomes = {};
		for ( const key of Object.keys(OUTCOME_LABELS) ) {
			outcomes[key] = (draft.outcomes?.[key] ?? []).map((uuid, index) => ({
				uuid,
				index,
				name: EffectAutomatorTool._displayName(uuid)
			}));
		}
		return {
			...foundry.utils.deepClone(draft),
			effectName: draft.effectUuid ? EffectAutomatorTool._displayName(draft.effectUuid) : "",
			outcomes
		};
	}

	/* -------------------------------------------- */
	/*  Draft lifecycle                             */
	/* -------------------------------------------- */

	_newDraft() {
		return {
			id: foundry.utils.randomID(),
			effectUuid: "",
			trigger: "turnStart",
			triggers: ["turnStart"],
			roll: { type: "reflex", dc: 20, useCasterDC: false },
			removeOnTrigger: false,
			replacePrevious: false,
			expireAtCasterTurn: false,
			outcomes: { criticalSuccess: [], success: [], failure: [], criticalFailure: [] }
		};
	}

	_startEdit(id) {
		const rule = EffectAutomatorTool._rule(id);
		if ( !rule ) return;
		this._draft = foundry.utils.deepClone(rule);
		EffectAutomatorTool._normalizeRule(this._draft);
		this.render({ force: true });
	}

	/** Bind the create/edit form controls to the draft. */
	_onRender(context, options) {
		const element = this.element;
		if ( !element ) return;
		const form = element.querySelector(".ea-form");
		if ( !form || !this._draft ) return;

		form.querySelectorAll("input[name='trigger']").forEach((box) => box.addEventListener("change", () => {
			const checked = [...form.querySelectorAll("input[name='trigger']:checked")].map((el) => el.value);
			// At least one trigger: re-check the last one instead of leaving none.
			this._draft.triggers = checked.length ? checked : (this._draft.triggers ?? [this._draft.trigger ?? "turnStart"]);
			this._draft.trigger = this._draft.triggers[0];
			if ( this._draft.triggers.includes("onApplied") ) this._draft.removeOnTrigger = true;
			this._draft.roll ??= { type: "reflex", dc: 20, useCasterDC: false };
			this.render();
		}));
		form.querySelector("input[name='replacePrevious']")?.addEventListener("change", (event) => {
			this._draft.replacePrevious = !!event.currentTarget.checked;
		});
		form.querySelector("input[name='expireAtCasterTurn']")?.addEventListener("change", (event) => {
			this._draft.expireAtCasterTurn = !!event.currentTarget.checked;
		});
		form.querySelector("select[name='rollType']")?.addEventListener("change", (event) => {
			this._draft.roll ??= { type: "reflex", dc: 20, useCasterDC: false };
			this._draft.roll.type = event.currentTarget.value;
			this.render();
		});
		form.querySelector("input[name='dc']")?.addEventListener("change", (event) => {
			this._draft.roll ??= { type: "reflex", dc: 20, useCasterDC: false };
			this._draft.roll.dc = event.currentTarget.value;
			this.render();
		});
		form.querySelector("input[name='useCasterDC']")?.addEventListener("change", (event) => {
			this._draft.roll ??= { type: "reflex", dc: 20, useCasterDC: false };
			this._draft.roll.useCasterDC = !!event.currentTarget.checked;
			this.render();
		});
		form.querySelector("input[name='removeOnTrigger']")?.addEventListener("change", (event) => {
			if ( (this._draft.triggers ?? [this._draft.trigger]).includes("onApplied") ) {
				this._draft.removeOnTrigger = true;
				this.render();
				return;
			}
			this._draft.removeOnTrigger = !!event.currentTarget.checked;
			this.render();
		});
	}

	_resetForm() {
		this._draft = null;
		this.render({ force: true });
	}

	async _save() {
		if ( !this._draft ) return;
		if ( !this._draft.effectUuid ) {
			ui.notifications.warn(Manager.localize("effectAutomator.needSource"));
			return;
		}
		const rule = foundry.utils.deepClone(this._draft);
		rule.effectUuid = this._draft.effectUuid;
		EffectAutomatorTool._normalizeRule(rule);
		await EffectAutomatorTool._upsertRule(rule);
		this._draft = null;
		this.render({ force: true });
	}

	async _deleteRule(id) {
		await EffectAutomatorTool._deleteRule(id);
		if ( this._draft?.id === id ) this._draft = null;
		this.render({ force: true });
	}

	/* -------------------------------------------- */
	/*  Source / outcome effect picking             */
	/* -------------------------------------------- */

	async _pickSource() {
		const uuid = await EffectPickerDialog.pick(Manager.localize("effectAutomator.pickSource"));
		if ( !uuid ) return;
		this._draft ??= this._newDraft();
		this._draft.effectUuid = uuid;
		if ( !this._draft.id ) this._draft.id = foundry.utils.randomID();
		this.render({ force: true });
	}

	async _pickOutcome(key) {
		if ( !this._draft ) return;
		this._draft.outcomes ??= { criticalSuccess: [], success: [], failure: [], criticalFailure: [] };
		const uuid = await EffectPickerDialog.pick(Manager.localize("effectAutomator.pickOutcome"));
		if ( !uuid ) return;
		const list = this._draft.outcomes[key] ?? [];
		if ( !list.includes(uuid) ) this._draft.outcomes[key] = [...list, uuid];
		this.render({ force: true });
	}

	_removeOutcome(key, index) {
		if ( !this._draft ) return;
		this._draft.outcomes ??= { criticalSuccess: [], success: [], failure: [], criticalFailure: [] };
		this._draft.outcomes[key] = (this._draft.outcomes[key] ?? []).filter((_, i) => i !== Number(index));
		this.render({ force: true });
	}
}
/* -------------------------------------------- */
/*  Effect picker dialog                        */
/* -------------------------------------------- */

class EffectPickerDialog {
	static pick(title) {
		let chosen = null;
		const content = `<div class="vibe-effect-picker">
			<input type="text" name="search" placeholder="${Manager.localize("effectAutomator.searchPlaceholder")}" />
			<ul class="vibe-picker-results"></ul>
		</div>`;
		return foundry.applications.api.DialogV2.wait({
			modal: true,
			content,
			window: { title },
			buttons: [{
				action: "cancel",
				label: Manager.localize("areaEffects.cancel"),
				// _onSubmit resolves with `callbackResult ?? action`, so a missing/null
				// return falls back to "cancel" — return false to signal dismissal.
				callback: () => false
			}],
			render: (event, dialog) => {
				const element = dialog.element;
				const input = element.querySelector("input[name='search']");
				const list = element.querySelector(".vibe-picker-results");
				if ( !input || !list ) return;
				const search = async (value) => {
					const results = await EffectAutomatorTool._searchEffects(value);
					EffectPickerDialog.renderResults(list, results);
				};
				input.addEventListener("input", () => search(input.value));
				list.addEventListener("click", (clickEvent) => {
					const button = clickEvent.target.closest?.("button[data-uuid]");
					if ( !button ) return;
					chosen = button.dataset.uuid;
					dialog.close();
				});
				search("");
				requestAnimationFrame(() => input?.focus());
			},
			close: () => chosen
		});
	}

	static renderResults(list, results) {
		if ( !list ) return;
		if ( !results.length ) {
			list.innerHTML = `<li class="vibe-picker-empty">${Manager.localize("areaEffects.searchEmpty")}</li>`;
			return;
		}
		list.innerHTML = results.map((entry) => {
			const img = entry.img ? `<img src="${entry.img}" alt="">` : "";
			return `<li><button type="button" data-uuid="${entry.uuid}">${img}<span>${entry.name}</span></button></li>`;
		}).join("");
	}
}
