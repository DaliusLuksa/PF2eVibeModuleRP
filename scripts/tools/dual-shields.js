import { Manager } from "../core/manager.js";

const MODULE_ID = "pf2e-vibemodulerp";
const RAISE_EFFECT_SLUG = "effect-raise-a-shield";
const RAISE_EFFECT_SOURCE = "Compendium.pf2e.equipment-effects.Item.2YgXoHvJfrDHucMr";

/* While > 0, the patched `heldShield` getter returns the system's own pick.
   Used for prepareMovementData (a held tower shield keeps its Speed penalty
   even when lowered) and for the generic Raise a Shield action (it needs a
   shield to pick before any shield is raised). Data prep is synchronous, so a
   plain counter is safe. */
let rawDepth = 0;

/**
 * Dual shields: pf2e only knows ONE shield per actor (`heldShield` = the best
 * equipped shield by AC bonus, then HP, then Hardness), and its Raise a Shield
 * effect does not remember which shield was raised. For characters this tool
 * makes the system see:
 *   - no shield while none is raised (no shield bar / shield data on the sheet);
 *   - exactly the shield whose own Raise a Shield button was used while raised
 *     (AC bonus, Hardness, HP, Shield Block damage all come from it).
 * NPCs keep the system behavior.
 */
export class DualShieldsTool {
	static id = "dual-shields";
	static category = "guardian";
	static enabledDefault = true;

	static _enabled = null;
	static _auxPatched = false;
	/** actor uuid -> shield id waiting for its Raise a Shield effect */
	static _pending = new Map();

	/* -------------------------------------------- */
	/*  Lifecycle                                   */
	/* -------------------------------------------- */

	/* The getter must be in place before actors are prepared (that happens
	   before `ready`), so it is installed at init and checks the setting
	   itself. */
	static init() {
		try {
			this._patchCharacterClass();
		} catch (error) {
			console.error(`${MODULE_ID} | dual-shields: could not patch character class`, error);
		}
	}

	static ready() {
		this._wrapRaiseAction();
		Hooks.on("preCreateItem", this._onPreCreateItem.bind(this));
		this._tryPatchAux();
		if (!this._auxPatched) {
			for (const hook of ["renderActorSheet", "controlToken", "createItem", "updateItem"]) {
				Hooks.on(hook, () => this._tryPatchAux());
			}
		}
		console.log(`${MODULE_ID} | dual-shields ready (raise buttons patched: ${this._auxPatched})`);
	}

	static _isOn() {
		if (this._enabled === null) {
			try {
				this._enabled = !!Manager.isEnabled(this.id);
			} catch {
				return false; // settings not readable yet: behave like the system
			}
		}
		return this._enabled;
	}

	/* -------------------------------------------- */
	/*  heldShield override                         */
	/* -------------------------------------------- */

	static _patchCharacterClass() {
		const cls = CONFIG.PF2E?.Actor?.documentClasses?.character;
		if (!cls) throw new Error("CONFIG.PF2E.Actor.documentClasses.character missing");
		const proto = cls.prototype;
		if (proto._vibeDualShields) return;

		let owner = proto;
		let descriptor = null;
		while (owner && !descriptor) {
			descriptor = Object.getOwnPropertyDescriptor(owner, "heldShield");
			if (!descriptor) owner = Object.getPrototypeOf(owner);
		}
		const original = descriptor?.get;
		if (typeof original !== "function") throw new Error("heldShield getter not found");

		const tool = this;
		Object.defineProperty(proto, "heldShield", {
			configurable: true,
			enumerable: descriptor.enumerable,
			get() {
				if (rawDepth > 0 || !tool._isOn()) return original.call(this);
				return tool._raisedShield(this, original);
			}
		});

		const prepareMovement = proto.prepareMovementData;
		if (typeof prepareMovement === "function") {
			proto.prepareMovementData = function (...args) {
				rawDepth++;
				try {
					return prepareMovement.apply(this, args);
				} finally {
					rawDepth--;
				}
			};
		}
		Object.defineProperty(proto, "_vibeDualShields", { value: true });
	}

	/** The shield the system should see: the raised one, or none. */
	static _raisedShield(actor, original) {
		const effect = actor.itemTypes?.effect?.find((e) => this._isRaiseEffect(e));
		if (!effect) return null;
		const shieldId = effect.flags?.[MODULE_ID]?.shieldId;
		const shield = shieldId ? actor.items.get(shieldId) : null;
		if (shield?.type === "shield" && shield.isEquipped) return shield;
		// Raised by something that didn't say which shield (or that shield is
		// no longer held): fall back to the system's own pick.
		return original.call(actor);
	}

	static _isRaiseEffect(item) {
		if (item?.type !== "effect") return false;
		const slug = item.system?.slug ?? item.slug;
		if (slug === RAISE_EFFECT_SLUG) return true;
		const source = item._stats?.compendiumSource ?? item.flags?.core?.sourceId;
		return source === RAISE_EFFECT_SOURCE;
	}

	/* -------------------------------------------- */
	/*  Remember which shield was raised            */
	/* -------------------------------------------- */

	/* Every held shield has its own "Raise a Shield" auxiliary action on its
	   strike. The class isn't exported, so its prototype is taken from a live
	   instance on any character's strikes. */
	static _tryPatchAux() {
		if (this._auxPatched) return;
		const actors = [...game.actors, ...(canvas?.tokens?.placeables ?? []).map((t) => t.actor).filter(Boolean)];
		for (const actor of actors) {
			if (actor?.type !== "character") continue;
			for (const strike of actor.system?.actions ?? []) {
				const aux = strike?.auxiliaryActions?.[0];
				if (!aux || typeof aux.execute !== "function") continue;
				this._patchAuxPrototype(Object.getPrototypeOf(aux));
				return;
			}
		}
	}

	static _patchAuxPrototype(proto) {
		if (this._auxPatched || proto._vibeDualShields) {
			this._auxPatched = true;
			return;
		}
		const execute = proto.execute;
		const tool = this;
		proto.execute = async function (...args) {
			const shield = this.action === "raise-a-shield" ? this.weapon?.shield : null;
			const actor = this.weapon?.parent;
			if (!shield || actor?.type !== "character") return execute.apply(this, args);
			tool._pending.set(actor.uuid, shield.id);
			try {
				return await execute.apply(this, args);
			} finally {
				tool._pending.delete(actor.uuid);
			}
		};
		Object.defineProperty(proto, "_vibeDualShields", { value: true });
		this._auxPatched = true;
	}

	static _onPreCreateItem(item) {
		const actor = item.parent;
		if (actor?.type !== "character" || !this._isRaiseEffect(item)) return;
		const shieldId = this._pending.get(actor.uuid);
		if (!shieldId) return;
		this._pending.delete(actor.uuid);
		item.updateSource({ [`flags.${MODULE_ID}.shieldId`]: shieldId });
	}

	/* The generic Raise a Shield action (actions list, macros) looks up the
	   strike of `heldShield` — which is null while nothing is raised. Let it see
	   the system's pick during its synchronous lookup; the strike's own raise
	   button then records that shield as usual. */
	static _wrapRaiseAction() {
		const actions = game.pf2e?.actions;
		const original = actions?.raiseAShield;
		if (typeof original !== "function" || original._vibeDualShields) return;
		const wrapped = function (...args) {
			rawDepth++;
			let result;
			try {
				result = original.apply(this, args);
			} finally {
				rawDepth--;
			}
			return result;
		};
		wrapped._vibeDualShields = true;
		actions.raiseAShield = wrapped;
	}
}
