import { Manager } from "../core/manager.js";

const FEAT_SLUG = "advantageous-assault";
const OPTION = "advantageous-assault";
const DOMAIN = "strike-damage";
const FLATCHECK_MODULE = "pf2e-flatcheck-helper";
/** How long a deleted (rerolled) attack stays matchable by its replacement. */
const REROLL_WINDOW_MS = 30000;
/** How long to wait for a flat check nobody can auto-roll (e.g. a GM-only one). */
const FLAT_WAIT_MS = 120000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Advantageous Assault (Fighter 6, Player Core p.144).
 *
 * The system's feat only has a toggle ("Advantageous Assault" checkbox on the
 * strikes, domain `strike-damage`) plus the hit damage bonus. The Failure
 * effect (damage = weapon dice, +2 two-handed, weapon damage type) is not
 * automated. A Strike lists no Critical Failure effect, so per Player Core
 * p.401 a critical miss uses the Failure effect too.
 *
 * - Attack with the box ticked that MISSES (failure or critical failure):
 *   the Concealed/Hidden flat check (pf2e-flatcheck-helper) is rolled with
 *   its own button, and if it passes (or there is none) a public damage card
 *   is posted. The box is unticked afterwards either way.
 * - Attack that HITS: the box stays ticked so the damage roll gets the
 *   system's bonus, and is unticked once a Strike damage roll is made.
 * - Start of the actor's turn: the box is unticked if it is still ticked.
 * - Hero Point reroll: pf2e deletes the old attack card and posts a new one.
 *   The old card's failure damage card is deleted and the new result is
 *   handled again (a reroll into a hit ticks the box again for the damage).
 *
 * Runs on the client that created the chat message (it owns the actor), so
 * nothing needs GM routing; the turn-start untick runs on the GM.
 */
export class AdvantageousAssaultTool {
	static id = "advantageous-assault";
	static category = "advantageous-assault";
	static enabledDefault = true;

	/** Deleted attack messages we handled, waiting for their reroll. */
	static _rerollPending = [];

	static ready() {
		Hooks.on("createChatMessage", this._onCreateMessage.bind(this));
		Hooks.on("deleteChatMessage", this._onDeleteMessage.bind(this));
		Hooks.on("pf2e.startTurn", this._onStartTurn.bind(this));
	}

	/* -------------------------------------------- */
	/*  Helpers                                     */
	/* -------------------------------------------- */

	static _feat(actor) {
		return actor?.itemTypes?.feat?.find((item) => item.slug === FEAT_SLUG) ?? null;
	}

	static _isTicked(actor) {
		return !!actor?.rollOptions?.[DOMAIN]?.[OPTION];
	}

	static async _setTicked(actor, value) {
		const feat = this._feat(actor);
		if (!feat || this._isTicked(actor) === value) return;
		try {
			await actor.toggleRollOption(DOMAIN, OPTION, feat.id, value);
		} catch (error) {
			console.error(`${Manager.id} | advantageous-assault: could not change the checkbox`, error);
		}
	}

	/** A Strike's attack or damage message (spell attacks have no strike flag). */
	static _isStrike(message) {
		const flags = message?.flags?.pf2e ?? {};
		return !!flags.strike || ["weapon", "melee"].includes(flags.origin?.type);
	}

	static _ownsActor(actor) {
		return !!actor?.testUserPermission?.(game.user, "OWNER");
	}

	/* -------------------------------------------- */
	/*  Hooks                                       */
	/* -------------------------------------------- */

	static _onCreateMessage(message, _options, userId) {
		try {
			if (userId !== game.user.id) return;
			const context = message.flags?.pf2e?.context;
			if (!context || !this._isStrike(message)) return;
			if (message.getFlag(Manager.id, "advantageousAssault")?.failureCard) return;
			const actor = message.actor;
			if (!this._feat(actor) || !this._ownsActor(actor)) return;

			if (context.type === "damage-roll") {
				// Hit path: the bonus was just rolled, the press is spent.
				if (this._isTicked(actor)) this._setTicked(actor, false);
				return;
			}
			if (context.type !== "attack-roll") return;

			const pending = context.isReroll ? this._takeRerollPending(message) : null;
			if (!pending && !this._isTicked(actor)) return;
			this._handleAttack(message, actor, pending).catch((error) =>
				console.error(`${Manager.id} | advantageous-assault failed`, error)
			);
		} catch (error) {
			console.error(`${Manager.id} | advantageous-assault failed`, error);
		}
	}

	/** pf2e's reroll deletes the old card first: remember the ones we handled. */
	static _onDeleteMessage(message) {
		try {
			const state = message.getFlag?.(Manager.id, "advantageousAssault");
			if (!state?.handled) return;
			const now = Date.now();
			this._rerollPending = this._rerollPending.filter((p) => now - p.time < REROLL_WINDOW_MS);
			this._rerollPending.push({
				time: now,
				actorUuid: message.actor?.uuid ?? null,
				originUuid: message.flags?.pf2e?.origin?.uuid ?? null,
				cardId: state.cardId ?? null
			});
		} catch {}
	}

	static _takeRerollPending(message) {
		const now = Date.now();
		const actorUuid = message.actor?.uuid ?? null;
		const originUuid = message.flags?.pf2e?.origin?.uuid ?? null;
		const index = this._rerollPending.findLastIndex(
			(p) => now - p.time < REROLL_WINDOW_MS && p.actorUuid === actorUuid && p.originUuid === originUuid
		);
		if (index < 0) return null;
		return this._rerollPending.splice(index, 1)[0];
	}

	/** Untick at the start of the actor's turn (GM, single writer). */
	static async _onStartTurn(combatant) {
		try {
			if (!game.user.isGM) return;
			const actor = combatant?.actor;
			if (this._isTicked(actor)) await this._setTicked(actor, false);
		} catch (error) {
			console.error(`${Manager.id} | advantageous-assault turn-start untick failed`, error);
		}
	}

	/* -------------------------------------------- */
	/*  Attack handling                             */
	/* -------------------------------------------- */

	static async _handleAttack(message, actor, pending) {
		// Remember on the card that we handled it, so a reroll can find it.
		await this._stamp(message, { handled: true, cardId: null });

		// A reroll replaces the old result: its failure card no longer applies.
		if (pending?.cardId) {
			try {
				await game.messages.get(pending.cardId)?.delete();
			} catch {}
		}

		const outcome = message.flags.pf2e.context.outcome ?? null;
		if (outcome === "success" || outcome === "criticalSuccess") {
			// Keep (or put back after a rerolled miss) the box for the damage roll.
			await this._setTicked(actor, true);
			return;
		}
		if (outcome !== "failure" && outcome !== "criticalFailure") return; // no target/DC: unknown

		await this._waitForDice(message.id);
		const flat = await this._resolveFlatChecks(message.id);
		let cardId = null;
		if (flat) {
			const card = await this._postFailureDamage(game.messages.get(message.id) ?? message, actor, outcome);
			cardId = card?.id ?? null;
		}
		const live = game.messages.get(message.id);
		if (live && cardId) await this._stamp(live, { handled: true, cardId });
		await this._setTicked(actor, false);
	}

	static async _stamp(message, data) {
		try {
			if (!message?.isOwner && !game.user.isGM) return;
			await message.setFlag(Manager.id, "advantageousAssault", data);
		} catch {}
	}

	static async _waitForDice(messageId) {
		try {
			if (!game.dice3d?.waitFor3DAnimationByMessageID) return;
			await Promise.race([game.dice3d.waitFor3DAnimationByMessageID(messageId), sleep(6000)]);
		} catch {}
	}

	/* -------------------------------------------- */
	/*  Flat checks (pf2e-flatcheck-helper)         */
	/* -------------------------------------------- */

	/**
	 * Port of the helper's `passedAllFlatChecks`, minus its "players can't see
	 * secret results" clause (the results sit in the message flags either way).
	 * Returns "pass", "fail" or "pending" (a roll is still missing).
	 */
	static _flatState(checks) {
		if (!checks || typeof checks !== "object") return "pass";
		let pending = false;
		for (const check of Object.values(checks)) {
			if (!check || !("finalDc" in check)) continue;
			if (check.finalDc == null || check.finalDc >= 20) return "fail";
			if (check.finalDc <= 1) continue;
			let roll = check.roll;
			if (roll == null) {
				pending = true;
				continue;
			}
			if (check.reroll) {
				if (check.reroll.keep === "low") roll = Math.min(check.reroll.oldRoll, roll);
				else if (check.reroll.keep === "high") roll = Math.max(check.reroll.oldRoll, roll);
			}
			if (roll < check.finalDc) return "fail";
		}
		return pending ? "pending" : "pass";
	}

	static _flatChecks(messageId) {
		return game.messages.get(messageId)?.flags?.[FLATCHECK_MODULE]?.flatchecks ?? null;
	}

	/** True when every flat check passed (or there were none). */
	static async _resolveFlatChecks(messageId) {
		let state = this._flatState(this._flatChecks(messageId));
		if (state !== "pending") return state === "pass";

		// Click the helper's own button for every unrolled check once the card is
		// rendered (it rolls, saves the result in the flags and re-renders), then
		// wait for the results (also covers a GM-only check rolled by the GM).
		const start = Date.now();
		let clicked = false;
		while (Date.now() - start < FLAT_WAIT_MS) {
			if (!game.messages.get(messageId)) return false;
			state = this._flatState(this._flatChecks(messageId));
			if (state !== "pending") return state === "pass";
			if (!clicked) {
				const buttons = this._pendingButtons(messageId);
				for (const button of buttons) button.click();
				clicked = buttons.length > 0;
			}
			await sleep(120);
		}
		console.log(`${Manager.id} | advantageous-assault: flat check was never rolled, no failure damage`);
		return false;
	}

	static _pendingButtons(messageId) {
		const element = document.querySelector(`li.chat-message[data-message-id="${messageId}"]`);
		if (!element) return [];
		const checks = this._flatChecks(messageId) ?? {};
		return [...element.querySelectorAll('button[data-action="roll-flatcheck"]')].filter(
			(button) => checks[button.dataset.key]?.roll == null
		);
	}

	/* -------------------------------------------- */
	/*  Failure damage card                         */
	/* -------------------------------------------- */

	static _failureDamage(weapon, options) {
		const dice = Math.max(1, Number(weapon?.system?.damage?.dice ?? 1) || 1);
		const twoHanded = Number(weapon?.handsHeld ?? weapon?.system?.equipped?.handsHeld ?? 0) === 2
			|| (options ?? []).includes("item:hands-held:2");
		const toggles = weapon?.system?.traits?.toggles ?? {};
		const type = String(
			toggles.versatile?.selected || toggles.modular?.selected || weapon?.system?.damage?.damageType || "bludgeoning"
		).toLowerCase();
		return { dice, twoHanded, total: dice + (twoHanded ? 2 : 0), type };
	}

	static async _postFailureDamage(attackMessage, actor, outcome) {
		try {
			const source = attackMessage.flags.pf2e;
			const weapon = attackMessage.item ?? (source.origin?.uuid ? fromUuidSync(source.origin.uuid) : null);
			const attackOptions = [...(source.context?.options ?? [])];
			const damage = this._failureDamage(weapon, attackOptions);

			const DamageRoll = CONFIG.Dice.rolls.find((cls) => cls.name === "DamageRoll") ?? Roll;
			const formula = `{${damage.total}[${damage.type}]}`;
			const roll = await new DamageRoll(DamageRoll.validate?.(formula) === false ? `${damage.total}` : formula).evaluate();

			const options = attackOptions.filter((o) => !String(o).startsWith("check:outcome:"));
			options.push("check:outcome:failure", OPTION, "damage");
			const domains = [
				weapon?.id ? `${weapon.id}-damage` : null,
				weapon?.slug ? `${weapon.slug}-damage` : null,
				"strike-damage",
				"damage"
			].filter(Boolean);
			const context = foundry.utils.deepClone(source.context);
			for (const key of ["dc", "dosAdjustments", "isReroll", "rollTwice", "substitutions", "mapIncreases"]) delete context[key];
			Object.assign(context, {
				type: "damage-roll",
				sourceType: "attack",
				domains,
				options: [...new Set(options)].sort(),
				outcome: "failure",
				unadjustedOutcome: null,
				notes: [],
				secret: false,
				messageMode: "public"
			});

			const esc = foundry.utils.escapeHTML ?? ((s) => String(s));
			const degree = outcome === "criticalFailure" ? "PF2E.Check.Result.Degree.Attack.criticalFailure" : "PF2E.Check.Result.Degree.Attack.failure";
			const title = Manager.localize("advantageousAssault.cardTitle");
			const detail = Manager.localize(damage.twoHanded ? "advantageousAssault.detailTwoHanded" : "advantageousAssault.detail", {
				dice: damage.dice
			});
			const flavor =
				`<h4 class="action"><strong>${esc(title)}</strong> <span class="subtitle degree-of-success">(<span class="failure">${esc(game.i18n.localize(degree))}</span>)</span></h4>` +
				`<div class="tags"><span class="tag" data-trait="press">${esc(game.i18n.localize("PF2E.TraitPress"))}</span>` +
				(weapon?.name ? `<hr class="vr"><span class="tag tag_alt">${esc(weapon.name)}</span>` : "") +
				`</div><hr><p>${esc(detail)}</p>`;

			const pf2e = { context };
			for (const key of ["origin", "strike", "target"]) {
				if (source[key]) pf2e[key] = foundry.utils.deepClone(source[key]);
			}
			return await ChatMessage.create(
				{
					speaker: foundry.utils.deepClone(attackMessage.speaker),
					flavor,
					rolls: [roll],
					flags: {
						pf2e,
						[Manager.id]: { advantageousAssault: { failureCard: true, attackMessageId: attackMessage.id } }
					}
				},
				{ messageMode: "public" }
			);
		} catch (error) {
			console.error(`${Manager.id} | advantageous-assault: failure damage card failed`, error);
			ui.notifications.warn(Manager.localize("advantageousAssault.cardFailed", { name: actor?.name ?? "" }));
			return null;
		}
	}
}
