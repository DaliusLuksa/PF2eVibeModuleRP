/**
 * pf2e bug: Item Alteration rules of a shield also hit its shield-bash weapon.
 *
 * `ShieldPF2e#generateWeapon` builds a temporary weapon for the shield's
 * Strike with the SAME `_id` as the shield and runs `performLatePreparation`
 * on it, which applies every Item Alteration rule to it (`singleItem`). A
 * shield rule targeting `itemId: "{item|id}"` therefore matches the weapon
 * too. Alterations that don't allow weapons (e.g. `ac-bonus`, armor/shield
 * only) fail validation there: pf2e logs "Item Alteration rules element on
 * item <shield> ... failed to validate: SchemaField#_validateRecursive" on
 * every actor preparation and marks the rule ignored. Seen with Sapling
 * Shield (Lesser) while expanded (its +1 AC rule).
 *
 * Fix (permanent, no setting): when an id-targeted alteration is applied to a
 * different item that only shares the target's id (a different type than the
 * real item on the actor), run it with warnings suppressed and restore the
 * rule's `ignored` state afterwards. Alterations that are valid for the bash
 * weapon still apply; invalid ones are dropped silently and the rule keeps
 * working for the real shield.
 */
export function installShieldBashAlterationFix() {
	const proto = game.pf2e?.RuleElements?.builtin?.ItemAlteration?.prototype;
	if (typeof proto?.applyAlteration !== "function") {
		console.warn("pf2e-vibemodulerp | shield-bash alteration fix: ItemAlteration rule element not found, fix not installed");
		return;
	}
	if (proto.applyAlteration._vibeShieldBashFix) return;

	const original = proto.applyAlteration;
	const wrapped = function (options = {}) {
		if (!isSameIdClone(this, options?.singleItem)) return original.call(this, options);
		const prevSuppress = this.suppressWarnings;
		const prevIgnored = this.ignored;
		this.suppressWarnings = true;
		try {
			return original.call(this, options);
		} finally {
			this.suppressWarnings = prevSuppress;
			this.ignored = prevIgnored;
		}
	};
	wrapped._vibeShieldBashFix = true;
	proto.applyAlteration = wrapped;
}

function isSameIdClone(rule, item) {
	try {
		if (!item || !rule.itemId) return false;
		const id = rule.resolveInjectedProperties(rule.itemId);
		if (!id || item.id !== id) return false;
		const real = rule.actor?.items?.get(id);
		return !!real && real !== item && real.type !== item.type;
	} catch {
		return false;
	}
}
