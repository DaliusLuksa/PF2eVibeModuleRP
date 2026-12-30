import { Manager } from "../core/manager.js";

/** Queued cards older than this are dropped (manual clicks, stale leftovers). */
const QUEUE_MAX_AGE_MS = 30000;
/** Longest wait for a Dice So Nice animation before applying damage. */
const DICE_TIMEOUT_MS = 4000;

/**
 * Persistent Damage Automation.
 *
 * PF2e rules (Player Core p. 445): at the end of your turn you take your
 * persistent damage, then roll a flat check (DC 15 unless lowered) to recover;
 * on a success the condition ends. Persistent damage all happens at once, and
 * resistances/weaknesses/immunities apply to it.
 *
 * The system already rolls the damage card at turn end
 * (`ConditionPF2e#onEndTurn` -> `DamageRoll#toMessage` flagged
 * `flags.pf2e.origin.uuid` = the condition) but leaves applying it and the
 * recovery check to a human. This tool finishes the job:
 *
 * - The active GM runs the turn lifecycle (core `#triggerTurnEvents`), so the
 *   cards are created on the GM's client, and `createChatMessage` (strict
 *   `userId === game.user.id`) queues them there.
 * - `Combatant#onEndTurn` awaits every card, THEN emits `pf2e.endTurn` - so
 *   at that hook all cards of the ending turn are queued. Only cards belonging
 *   to that combatant's actors (incl. a PC's familiar, which the system also
 *   processes) are handled. Cards from a manual left-click on the condition
 *   are never picked up by a turn end of a different creature and age out,
 *   and nothing happens outside combat (no `pf2e.endTurn` there).
 * - All of one creature's persistent cards become ONE `applyDamage` call (one
 *   "took X damage" card with Undo). IWR still applies per damage type:
 *   `applyIWR` walks each roll instance separately. The combined roll keeps
 *   the `persistent` category with `evaluatePersistent` so it is not turned
 *   into new persistent conditions. Rolls from critical hits (crit immunity
 *   math depends on the original dice) are applied as their own hits.
 * - Then each condition's own `rollRecovery()` (system flat check at the
 *   condition's DC, removes it on success, no dialog). Skipped once the
 *   creature is dead.
 */
export class PersistentDamageTool {
	static id = "persistent-damage";
	static category = "persistent-damage";
	static enabledDefault = true;

	/** Queued turn-end cards: {messageId, conditionUuid, time}. */
	static _queue = [];

	/* -------------------------------------------- */
	/*  Lifecycle                                   */
	/* -------------------------------------------- */

	static ready() {
		Hooks.on("createChatMessage", this._onCreateMessage.bind(this));
		Hooks.on("pf2e.endTurn", this._onEndTurn.bind(this));
		console.log(`${Manager.id} | persistent-damage hooks installed`);
	}

	/* -------------------------------------------- */
	/*  Collecting cards                            */
	/* -------------------------------------------- */

	static _onCreateMessage(message, _options, userId) {
		if ( userId !== game.user.id || !game.user.isGM ) return;
		if ( !game.combat?.started || !Manager.isEnabled(this.id) ) return;
		const condition = this._conditionFor(message);
		if ( !condition ) return;
		this._queue.push({ messageId: message.id, conditionUuid: condition.uuid, time: Date.now() });
	}

	/** The persistent-damage condition a damage card was rolled for, if any. */
	static _conditionFor(message) {
		const uuid = message?.flags?.pf2e?.origin?.uuid;
		if ( !uuid || typeof uuid !== "string" ) return null;
		let item = null;
		try {
			item = fromUuidSync(uuid);
		} catch ( _error ) {
			return null;
		}
		if ( !item?.isOfType?.("condition") || item.slug !== "persistent-damage" || !item.system?.persistent ) return null;
		const roll = message.rolls?.[0];
		if ( !roll?.instances?.some?.((instance) => instance.persistent) ) return null;
		return item;
	}

	/* -------------------------------------------- */
	/*  Turn end                                    */
	/* -------------------------------------------- */

	static async _onEndTurn(combatant, _encounter, userId) {
		try {
			if ( userId !== game.user.id || !game.user.isGM ) return;
			if ( !Manager.isEnabled(this.id) ) {
				this._queue = [];
				return;
			}
			const now = Date.now();
			this._queue = this._queue.filter((entry) => now - entry.time <= QUEUE_MAX_AGE_MS);
			if ( !this._queue.length ) return;

			const actors = this._turnActors(combatant);
			const groups = new Map();
			const remaining = [];
			for ( const entry of this._queue ) {
				const message = game.messages.get(entry.messageId);
				const condition = message ? this._conditionFor(message) : null;
				const actor = condition?.actor ?? null;
				if ( !actor ) continue;
				if ( !actors.has(actor) ) {
					remaining.push(entry);
					continue;
				}
				const key = actor.uuid;
				if ( !groups.has(key) ) groups.set(key, { actor, items: [] });
				groups.get(key).items.push({ message, condition });
			}
			this._queue = remaining;

			for ( const group of groups.values() ) await this._resolve(group.actor, group.items);
		} catch ( error ) {
			console.error(`${Manager.id} | persistent-damage failed`, error);
		}
	}

	/** Actors whose conditions the system processed for this turn end. */
	static _turnActors(combatant) {
		const actors = new Set();
		for ( const token of combatant?.tokens ?? [] ) {
			if ( token?.actor ) actors.add(token.actor);
		}
		if ( combatant?.actor ) actors.add(combatant.actor);
		const familiar = combatant?.actor?.isOfType?.("character") ? combatant.actor.familiar : null;
		if ( familiar ) actors.add(familiar);
		return actors;
	}

	/* -------------------------------------------- */
	/*  Damage + recovery                           */
	/* -------------------------------------------- */

	static async _resolve(actor, items) {
		if ( actor.isDead ) return;
		await this._afterDice(items.at(-1)?.message);

		const token = items.map(({ message }) => message.token).find(Boolean)
			?? actor.getActiveTokens?.(false, true)?.[0]
			?? null;
		const plain = [];
		const separate = [];
		for ( const entry of items ) {
			const roll = entry.message.rolls[0];
			if ( roll?.options?.degreeOfSuccess === 3 ) separate.push(entry);
			else plain.push(entry);
		}

		const hits = [];
		if ( plain.length === 1 ) separate.unshift(plain[0]);
		else if ( plain.length > 1 ) {
			const combined = await this._combineRolls(plain);
			if ( combined ) hits.push({ damage: combined, entries: plain });
			else separate.push(...plain);
		}
		for ( const entry of separate ) hits.push({ damage: entry.message.rolls[0], entries: [entry] });

		for ( const hit of hits ) {
			if ( actor.isDead ) break;
			const rollOptions = new Set(actor.getSelfRollOptions());
			for ( const { condition } of hit.entries ) {
				for ( const option of condition.getRollOptions("item") ) rollOptions.add(option);
			}
			console.log(`${Manager.id} | persistent-damage: applying ${hit.damage.total} to ${actor.name}`, hit.damage.formula);
			await actor.applyDamage({
				damage: hit.damage,
				token,
				item: hit.entries.length === 1 ? hit.entries[0].condition : null,
				rollOptions
			});
		}

		for ( const { condition } of items ) {
			if ( actor.isDead ) {
				console.log(`${Manager.id} | persistent-damage: ${actor.name} is dead, no recovery checks`);
				break;
			}
			const live = actor.items.get(condition.id);
			if ( !live?.system?.persistent ) continue;
			await live.rollRecovery();
		}
	}

	/**
	 * One DamageRoll holding every card's already-rolled persistent totals,
	 * e.g. `{(5)[persistent,fire],(3)[persistent,bleed]}`. Returns null when
	 * the system rejects the formula (caller falls back to separate hits).
	 */
	static async _combineRolls(entries) {
		const DamageRoll = CONFIG.Dice.rolls.find((cls) => cls.name === "DamageRoll");
		if ( !DamageRoll ) return null;
		const parts = [];
		for ( const { message } of entries ) {
			for ( const instance of message.rolls[0]?.instances ?? [] ) {
				if ( !instance.persistent ) continue;
				parts.push(`(${Math.max(0, Number(instance.total) || 0)})[persistent,${instance.type}]`);
			}
		}
		if ( !parts.length ) return null;
		const formula = `{${parts.join(",")}}`;
		try {
			if ( DamageRoll.validate?.(formula) === false ) return null;
			return await new DamageRoll(formula, {}, { evaluatePersistent: true }).evaluate();
		} catch ( error ) {
			console.warn(`${Manager.id} | persistent-damage: could not combine ${formula}`, error);
			return null;
		}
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
}
