import { Manager } from "../core/manager.js";
import { ActionTrackerTool } from "./action-tracker.js";

/**
 * Item activations that are a toggleable roll option on the item.
 * Key = the RollOption `option`; `cost` = actions per flip; `on`/`off` =
 * suffix for the Action Tracker entry name ("<item name>: <suffix>").
 * Add new activated items here.
 */
const TOGGLES = {
	// Sapling Shield (Lesser/Moderate/Greater): Activate (1 action) to become a
	// tower shield, Activate again to revert to a buckler.
	"expanded-buckler": { cost: 1, on: "Expand", off: "Revert" }
};

/**
 * Activation toggles → Action Tracker.
 *
 * Some items model a 1-action activation as a toggleable `RollOption` rule
 * (e.g. Sapling Shield's "expanded-buckler" checkbox on the Actions tab).
 * Flipping such a checkbox (sheet or Party Hub) logs the activation in the
 * Action Tracker — both directions, since reverting is another activation —
 * only while that character is the current combatant of a started combat.
 *
 * Runs on the client that made the change (it owns the actor); the Action
 * Tracker routes its own entry to the GM.
 */
export class ActivationTogglesTool {
	static id = "activation-toggles";
	static category = "activation-toggles";
	static enabledDefault = true;

	/** item uuid → {values: Map<option, bool>, at} captured in preUpdateItem. */
	static _before = new Map();

	static ready() {
		Hooks.on("preUpdateItem", this._onPreUpdateItem.bind(this));
		Hooks.on("updateItem", this._onUpdateItem.bind(this));
	}

	static _enabled() {
		return Manager.isEnabled?.(this.id) ?? true;
	}

	/** option → current value of every tracked toggle rule on the item (source). */
	static _values(item) {
		const values = new Map();
		const rules = item?._source?.system?.rules ?? [];
		for (const rule of rules) {
			if (rule?.key !== "RollOption" || !rule.toggleable || !TOGGLES[rule.option]) continue;
			values.set(rule.option, rule.value === true);
		}
		return values;
	}

	static _onPreUpdateItem(item, change, _options, userId) {
		if (userId !== game.user.id || !this._enabled() || !item.actor) return;
		if (!foundry.utils.hasProperty(change, "system.rules")) return;
		const values = this._values(item);
		if (values.size) this._before.set(item.uuid, { values, at: Date.now() });
	}

	static _onUpdateItem(item, _change, _options, userId) {
		if (userId !== game.user.id) return;
		const before = this._before.get(item.uuid);
		if (!before) return;
		this._before.delete(item.uuid);
		// A stale snapshot belongs to an update that never landed.
		if (Date.now() - before.at > 5000) return;
		const after = this._values(item);
		for (const [option, wasOn] of before.values) {
			const isOn = after.get(option);
			if (isOn === undefined || isOn === wasOn) continue;
			this._log(item, TOGGLES[option], isOn);
		}
	}

	static _log(item, config, isOn) {
		const actor = item.actor;
		const combatant = game.combat?.started ? game.combat.combatant : null;
		if (!actor || !combatant?.actor || combatant.actor.id !== actor.id) return;
		const suffix = isOn ? config.on : config.off;
		const name = suffix ? `${item.name}: ${suffix}` : item.name;
		ActionTrackerTool.logExternal?.(actor, { name, cost: config.cost, icon: { img: item.img } })?.catch?.((error) =>
			console.warn(`${Manager.id} | activation-toggles: action tracker log failed`, error)
		);
	}
}
