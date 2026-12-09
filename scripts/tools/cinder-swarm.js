const MODULE_ID = "pf2e-vibemodulerp";
const SYSTEM_ID = "pf2e";
const SPELL_NAME = "Cinder Swarm";

/* Quick links to the module's Cinder Swarm markers (shared `vibe-spell-effects`
   pack), one per insect variant. Display text is always included so the links
   never show "Unknown". Dragging a marker from the spell's chat card onto the
   target starts the Effect Automator rules (saves, Fireflies conditions,
   damage) and repeats them on the first Sustain each round. */
const EFFECT_IDS = ["CindSwrmAnts0001", "CindSwrmFlies001"];
const EFFECT_LINKS = [
	`<p>@UUID[Compendium.pf2e-vibemodulerp.vibe-spell-effects.Item.CindSwrmAnts0001]{Spell Effect: Cinder Swarm (Fire Ants)}</p>`,
	`<p>@UUID[Compendium.pf2e-vibemodulerp.vibe-spell-effects.Item.CindSwrmFlies001]{Spell Effect: Cinder Swarm (Fireflies)}</p>`
].join("\n");

export class CinderSwarmTool {
	static id = "cinder-swarm";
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

	/** Remove every existing Cinder Swarm link paragraph (with or without display
	 *  text) so re-runs never stack duplicates. */
	static _stripExistingLinks(description) {
		let next = description;
		for ( const id of EFFECT_IDS ) {
			const pattern = new RegExp(
				`\\n?<p>@UUID\\[Compendium\\.pf2e-vibemodulerp\\.vibe-spell-effects\\.Item\\.${id}\\](?:\\{[^}]*\\})?<\\/p>\\n?`,
				"g"
			);
			next = next.replace(pattern, "");
		}
		return next;
	}

	/** Insert the links before the `<hr>` that introduces the Heightened block,
	 *  or before the Heightened paragraph, or at the end. Whitespace around the
	 *  insertion point is normalized so stripping two adjacent links and
	 *  re-inserting them always gives the same text (idempotent). */
	static _transformDescription(description) {
		const next = this._stripExistingLinks(description);
		const join = (before, after) => `${before.trimEnd()}\n${EFFECT_LINKS}${after ? `\n${after.trimStart()}` : ""}`;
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
			console.error(`${MODULE_ID} | cinder-swarm description patch failed`, error);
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
