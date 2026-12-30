import { Manager } from "../core/manager.js";

const TOOLBELT = "pf2e-toolbelt";
const FLAG = "spellRecognition";

/**
 * Spell Recognition — auto-reveals enemy spells a party caster knows.
 *
 * pf2e-toolbelt's "anonymous" feature hides spells cast by non-player-owned
 * actors ("Is casting a spell.."). Toolbelt itself only reveals a spell that a
 * party member has slotted / in a repertoire. This tool widens that:
 *
 * - Player Core p.303 "Identifying Spells": a creature that has the spell in
 *   its repertoire, or prepared that day (even if already cast), automatically
 *   knows it. Any non-prepared entry (spontaneous, innate, focus, ritual)
 *   counts; a prepared entry counts when the spell sits in a slot (or is a
 *   flexible caster's signature spell).
 * - House rule (GM request): a WIZARD also recognizes every spell in their
 *   spellbook, i.e. any spell in one of their prepared entries, slotted or not.
 * - Only living party members (`game.actors.party.members`, no Dead status)
 *   count. No line-of-sight check (maps are unreliable).
 *
 * On a match the message is flagged BEFORE creation (preCreateChatMessage on
 * the creating client, normally the GM) with toolbelt's own reveal flag
 * (`flags.pf2e-toolbelt.anonymous.revealed`), so every client renders the full
 * card. Toolbelt skips its own "Revealed By" line for revealed messages, so the
 * same line (same localized label) is added here at render time from the
 * recogniser names stored in our flag. The message content is never edited.
 */
export class SpellRecognitionTool {
	static id = "spell-recognition";
	static category = "spell-recognition";
	static enabledDefault = true;

	static ready() {
		if (!game.modules.get(TOOLBELT)?.active) return;
		Hooks.on("preCreateChatMessage", this._onPreCreate.bind(this));
		Hooks.on("renderChatMessageHTML", this._onRender.bind(this));
	}

	/** Toolbelt is hiding enemy spells at all. */
	static _hidingActive() {
		try {
			return !!game.settings.get(TOOLBELT, "anonymous.spell");
		} catch {
			return false;
		}
	}

	/* -------------------------------------------- */
	/*  Message creation                            */
	/* -------------------------------------------- */

	static _onPreCreate(message, data, options, userId) {
		try {
			if (userId !== game.user.id || !this._hidingActive()) return;
			if (message.flags?.pf2e?.origin?.type !== "spell") return;
			if (message.getFlag(TOOLBELT, "anonymous.revealed")) return;
			const caster = message.actor;
			if (!caster || caster.hasPlayerOwner) return;
			const spell = message.item;
			if (!spell?.isOfType?.("spell")) return;
			const names = this._recognisers(spell);
			if (!names.length) return;
			message.updateSource({
				[`flags.${TOOLBELT}.anonymous.revealed`]: true,
				[`flags.${Manager.id}.${FLAG}`]: { names }
			});
			console.log(`${Manager.id} | spell-recognition: "${spell.name}" recognised by ${names.join(", ")}`);
		} catch (error) {
			console.error(`${Manager.id} | spell-recognition: check failed`, error);
		}
	}

	/** Names of living party members who know this spell. */
	static _recognisers(spell) {
		const sourceId = spell.sourceId ?? null;
		const slug = spell.slug ?? null;
		const members = game.actors.party?.members ?? [];
		return members
			.filter((actor) => actor && !actor.isDead && this._knowsSpell(actor, sourceId, slug))
			.map((actor) => actor.name);
	}

	static _knowsSpell(actor, sourceId, slug) {
		const isWizard = actor.class?.slug === "wizard";
		return (actor.itemTypes?.spell ?? []).some((spell) => {
			const same = (sourceId && spell.sourceId === sourceId) || (slug && spell.slug === slug);
			if (!same) return false;
			const entry = spell.spellcasting;
			if (!entry) return false;
			if (!entry.isPrepared) return true; // repertoire, innate, focus, ritual
			if (isWizard) return true; // house rule: the whole spellbook counts
			if (entry.isFlexible) return !!spell.system.location?.signature;
			const slots = Object.values(entry.system?.slots ?? {});
			return slots.some((slot) => (slot?.prepared ?? []).some((p) => p?.id === spell.id));
		});
	}

	/* -------------------------------------------- */
	/*  Render: "Revealed By" line                  */
	/* -------------------------------------------- */

	static _onRender(message, html) {
		const names = message.getFlag?.(Manager.id, FLAG)?.names;
		if (!names?.length) return;
		const root = html instanceof HTMLElement ? html : html?.[0];
		const content = root?.querySelector?.(".card-content");
		if (!content || content.querySelector("[data-vibe-spell-recognition]")) return;
		const label = game.i18n.localize(`${TOOLBELT}.anonymous.revealed`);
		const line = document.createElement("p");
		line.className = "item-block-line";
		line.dataset.vibeSpellRecognition = "";
		const strong = document.createElement("strong");
		strong.textContent = label;
		line.append(strong, ` ${names.join(", ")}`);
		content.prepend(line);
	}
}
