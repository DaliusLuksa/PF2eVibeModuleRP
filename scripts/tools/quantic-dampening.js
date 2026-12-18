const MODULE_ID = "pf2e-vibemodulerp";
const SYSTEM_ID = "pf2e";
const SPELL_NAME = "Quantic Dampening";

/* Quick link to the module's Quantic Dampening effect (shared
   `vibe-spell-effects` pack). The effect only carries the aura (15 ft, 30 ft
   at rank 8 via the effect's level) — no save automation yet. Display text is
   always included so the link never shows "Unknown". */
const EFFECT_ID = "QuantDampAura001";
const EFFECT_LINK = `<p>@UUID[Compendium.pf2e-vibemodulerp.vibe-spell-effects.Item.${EFFECT_ID}]{Spell Effect: Quantic Dampening}</p>`;

export class QuanticDampeningTool {
	static id = "quantic-dampening";
	static category = "spell-effects";
	static enabledDefault = true;

	/* -------------------------------------------- */
	/*  Lifecycle                                   */
	/* -------------------------------------------- */

	static ready() {
		this._patchExistingSpells();
		Hooks.on("preCreateItem", this._onPreCreateItem.bind(this));
	}

	/* -------------------------------------------- */
	/*  Description transformation                  */
	/* -------------------------------------------- */

	/** Remove every existing link paragraph (with or without display text) so
	 *  re-runs never stack duplicates. */
	static _stripExistingLinks(description) {
		const pattern = new RegExp(
			`\\n?<p>@UUID\\[Compendium\\.pf2e-vibemodulerp\\.vibe-spell-effects\\.Item\\.${EFFECT_ID}\\](?:\\{[^}]*\\})?<\\/p>\\n?`,
			"g"
		);
		return description.replace(pattern, "");
	}

	/** Insert the link before the `<hr>` that introduces the Heightened block,
	 *  or before the Heightened paragraph, or at the end (idempotent). */
	static _transformDescription(description) {
		const next = this._stripExistingLinks(description);
		const join = (before, after) => `${before.trimEnd()}\n${EFFECT_LINK}${after ? `\n${after.trimStart()}` : ""}`;
		const heightened = next.match(/<p><strong>Heightened[^<]*<\/strong>/);
		if ( !heightened ) return join(next, "");
		const divider = next.slice(0, heightened.index).match(/<hr\s*\/?>/gi)?.pop();
		if ( divider !== undefined ) {
			const dividerIndex = next.lastIndexOf(divider, heightened.index);
			return join(next.slice(0, dividerIndex), next.slice(dividerIndex));
		}
		return join(next.slice(0, heightened.index), next.slice(heightened.index));
	}

	/* -------------------------------------------- */
	/*  Patching spell copies                       */
	/* -------------------------------------------- */

	static async _patchExistingSpells() {
		if ( !game.user.isGM ) return;
		try {
			for ( const actor of game.actors ) {
				const updates = [];
				for ( const item of actor.items ) {
					if ( item.type !== "spell" || item.name !== SPELL_NAME ) continue;
					const description = item.system?.description?.value ?? "";
					const next = this._transformDescription(description);
					if ( next === description ) continue;
					updates.push({ _id: item.id, "system.description.value": next });
				}
				if ( updates.length > 0 ) await actor.updateEmbeddedDocuments("Item", updates);
			}
		} catch (error) {
			console.error(`${MODULE_ID} | quantic-dampening description patch failed`, error);
		}
	}

	static _onPreCreateItem(item, data, options, userId) {
		if ( game.system.id !== SYSTEM_ID || userId !== game.user.id ) return true;
		if ( item.type !== "spell" || item.name !== SPELL_NAME ) return true;
		const description = item.system?.description?.value ?? "";
		const next = this._transformDescription(description);
		if ( next !== description ) item.updateSource({ "system.description.value": next });
		return true;
	}
}
