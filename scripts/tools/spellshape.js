import { Manager } from "../core/manager.js";
import { ActionTrackerTool } from "./action-tracker.js";

const OPTION = "spellshape";

/**
 * Spellshape toggle automation.
 *
 * Every spellshape feat (Reach Spell, Widen Spell, ...) carries a mergeable,
 * toggleable `RollOption` (option `spellshape`, placement `spellcasting`, one
 * suboption per feat). pf2e merges them into ONE "Spellshape" toggle with a
 * dropdown, and `RollOptionRuleElement#toggle` batch-writes `value` +
 * `selection` to every merged feat's rule.
 *
 * - Turning the toggle ON logs the selected feat in the Action Tracker with
 *   its own action cost (`item.actionCost`, e.g. Reach Spell = 1 action) —
 *   only while that character is the current combatant.
 * - Casting a spell (the spell card: `flags.pf2e.casting`, not its attack /
 *   damage rolls) turns the toggle OFF again, since a spellshape applies to
 *   the next spell only.
 *
 * Both run on the client that made the change (it owns the actor), so no GM
 * routing is needed; the Action Tracker routes its own entry to the GM.
 */
export class SpellshapeTool {
	static id = "spellshape";
	static category = "spellshape";
	static enabledDefault = true;

	/** actor uuid → toggle state captured in preUpdateItem (one per batch). */
	static _before = new Map();

	static ready() {
		Hooks.on("preUpdateItem", this._onPreUpdateItem.bind(this));
		Hooks.on("updateItem", this._onUpdateItem.bind(this));
		Hooks.on("createChatMessage", this._onCreateMessage.bind(this));
	}

	static _enabled() {
		return Manager.isEnabled?.(this.id) ?? true;
	}

	/** The spellshape RollOption rules (source) on an item. */
	static _rules(item) {
		const rules = item?._source?.system?.rules ?? item?.system?.rules ?? [];
		return rules.filter((r) => r?.key === "RollOption" && r.option === OPTION && r.toggleable);
	}

	/**
	 * The actor's merged Spellshape toggle state, read from the feats' rule
	 * sources: `{on, selection, domain, item}` — `item` is the feat whose
	 * suboption is selected (each feat's rule lists only its own suboption).
	 */
	static _state(actor) {
		let on = false;
		let selection = null;
		let domain = "all";
		const holders = [];
		for (const item of actor?.items ?? []) {
			for (const rule of this._rules(item)) {
				holders.push({ item, rule });
				if (rule.value === true) on = true;
				if (rule.selection && !selection) selection = rule.selection;
				if (rule.domain) domain = rule.domain;
			}
		}
		if (!holders.length) return null;
		const owner =
			holders.find(({ rule }) => (rule.suboptions ?? []).some((s) => s?.value === selection))?.item ??
			holders[0].item;
		return { on, selection, domain, item: owner };
	}

	static _onPreUpdateItem(item, change, _options, userId) {
		if (userId !== game.user.id || !this._enabled()) return;
		const actor = item.actor;
		if (!actor || !this._rules(item).length) return;
		// A snapshot older than a few seconds belongs to an update that never
		// landed (failed/refused) — replace it instead of reusing it.
		const existing = this._before.get(actor.uuid);
		if (existing && Date.now() - existing.at < 5000) return;
		const state = this._state(actor);
		if (state) this._before.set(actor.uuid, { ...state, at: Date.now() });
	}

	static _onUpdateItem(item, _change, _options, userId) {
		if (userId !== game.user.id) return;
		const actor = item.actor;
		if (!actor || !this._before.has(actor.uuid)) return;
		// The batch's first updateItem consumes the snapshot: later items of the
		// same batch see no snapshot and are ignored (one log per toggle).
		const before = this._before.get(actor.uuid);
		this._before.delete(actor.uuid);
		const after = this._state(actor);
		if (!after || before.on || !after.on) return;
		this._logActivation(actor, after.item);
	}

	/** Action Tracker entry for the selected spellshape feat (cost from its data). */
	static _logActivation(actor, feat) {
		if (!feat) return;
		const combatant = game.combat?.started ? game.combat.combatant : null;
		if (!combatant?.actor || combatant.actor.id !== actor.id) return;
		const actionCost = feat.actionCost;
		const cost = actionCost && actionCost.type === "action" ? Number(actionCost.value) || 0 : 0;
		ActionTrackerTool.logExternal?.(actor, { name: feat.name, cost, icon: { img: feat.img } })?.catch?.((error) =>
			console.warn(`${Manager.id} | spellshape: action tracker log failed`, error)
		);
	}

	/** A spell was cast (its chat card) → turn Spellshape off. */
	static async _onCreateMessage(message, _options, userId) {
		if (userId !== game.user.id || !this._enabled()) return;
		const flags = message.flags?.pf2e;
		if (!flags?.casting) return;
		const type = flags.context?.type;
		if (type && type !== "spell-cast") return;
		const actor = message.actor;
		if (!actor?.isOwner) return;
		const state = this._state(actor);
		if (!state?.on) return;
		try {
			await actor.toggleRollOption(state.domain, OPTION, state.item?.id ?? null, false, state.selection);
		} catch (error) {
			console.warn(`${Manager.id} | spellshape: could not turn the toggle off`, error);
		}
	}
}
