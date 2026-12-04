const MODULE_ID = "pf2e-vibemodulerp";
const SYSTEM_ID = "pf2e";
const SPELL_NAME = "Laughing Fit";

/* Quick link to the module's Laughing Fit spell effect (shared
   `vibe-spell-effects` pack). Display text is always included so the link never
   shows "Unknown". The effect asks for the save result when applied: Failure and
   Critical Failure lock Slowed 1 to it, Critical Failure also adds Prone. */
const EFFECT_LINK = `<p>@UUID[Compendium.pf2e-vibemodulerp.vibe-spell-effects.Item.LaughingFitEff01]{Spell Effect: Laughing Fit}</p>`;

export class LaughingFitTool {
	static id = "laughing-fit";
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

	/** Remove every existing Laughing Fit effect link paragraph (with or without
	 *  display text) so re-runs never stack duplicates. */
	static _stripExistingLinks(description) {
		return description.replace(
			/\n?<p>@UUID\[Compendium\.pf2e-vibemodulerp\.vibe-spell-effects\.Item\.LaughingFitEff01\](?:\{[^}]*\})?<\/p>\n?/g,
			""
		);
	}

	/** Insert the link before the `<hr>` that introduces the Heightened block, or
	 *  before the Heightened paragraph, or at the end (Laughing Fit has no
	 *  Heightened entry, so the link lands after the Critical Failure line). */
	static _transformDescription(description) {
		const next = this._stripExistingLinks(description);
		const heightened = next.match(/<p><strong>Heightened[^<]*<\/strong>/);
		if (!heightened) return `${next}\n${EFFECT_LINK}`;
		const divider = next.slice(0, heightened.index).match(/<hr\s*\/?>/gi)?.pop();
		if (divider !== undefined) {
			const dividerIndex = next.lastIndexOf(divider, heightened.index);
			return `${next.slice(0, dividerIndex)}\n${EFFECT_LINK}\n${next.slice(dividerIndex)}`;
		}
		return `${next.slice(0, heightened.index)}\n${EFFECT_LINK}\n${next.slice(heightened.index)}`;
	}

	/* -------------------------------------------- */
	/*  Patching spell copies                       */
	/* -------------------------------------------- */

	static async _patchExistingSpells() {
		if (!game.user.isGM) return;
		try {
			for (const actor of game.actors) {
				const updates = [];
				for (const item of actor.items) {
					if (item.type !== "spell" || item.name !== SPELL_NAME) continue;
					const description = item.system?.description?.value ?? "";
					const next = this._transformDescription(description);
					if (next === description) continue;
					updates.push({ _id: item.id, "system.description.value": next });
				}
				if (updates.length > 0) await actor.updateEmbeddedDocuments("Item", updates);
			}
		} catch (error) {
			console.error(`${MODULE_ID} | laughing-fit description patch failed`, error);
		}
	}

	static _onPreCreateItem(item, data, options, userId) {
		if (game.system.id !== SYSTEM_ID || userId !== game.user.id) return true;
		if (item.type !== "spell" || item.name !== SPELL_NAME) return true;
		const description = item.system?.description?.value ?? "";
		const next = this._transformDescription(description);
		if (next !== description) item.updateSource({ "system.description.value": next });
		return true;
	}
}
