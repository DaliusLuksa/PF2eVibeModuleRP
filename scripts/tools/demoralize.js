import { Manager } from "../core/manager.js";

const SOCKET_EVENT = `module.${Manager.id}`;
const SOCKET_APPLY_REQUEST = "demoralizeApplyRequest";
const SOCKET_APPLY_RESULT = "demoralizeApplyResult";
const GM_RESPONSE_TIMEOUT_MS = 20_000;
const DICE_TIMEOUT_MS = 15_000;

const RANGE_FT = 30;
const IMMUNITY_MINUTES = 10;
const IMMUNITY_SLUG = "demoralize-immunity";
const GLARE_SLUG = "intimidating-glare";
const UNINTELLIGIBLE_OPTION = "action:demoralize:unintelligible";
const DEMORALIZE_UUID = "Compendium.pf2e.actionspf2e.Item.2u915NdUyQan6uKF";
const DEMORALIZE_IMG = "icons/skills/social/intimidation-impressing.webp";

/** Demoralize traits; Intimidating Glare swaps auditory for visual (Player Core p.257). */
const BASE_TRAITS = ["auditory", "concentrate", "emotion", "fear", "mental"];
const GLARE_TRAITS = ["concentrate", "emotion", "fear", "mental", "visual"];

/**
 * [Vibed] Demoralize.
 *
 * Runs the system's own Demoralize action check against exactly one target and
 * automates what the action text leaves to the table (Player Core p.240):
 *
 * - Range 30 ft, one creature target (not yourself).
 * - Language: if the target shares no language with the demoralizer, the
 *   system's own −4 "Unintelligible" circumstance penalty is switched on via
 *   the `action:demoralize:unintelligible` roll option. Intimidating Glare
 *   (feat slug `intimidating-glare`) removes the penalty and swaps the
 *   auditory trait for visual (system variant with a traits override).
 * - Sense gate: auditory Demoralize can't affect a Deafened target, visual
 *   (Glare) can't affect a Blinded one; a target immune to one of the action's
 *   traits or to frightened is refused too.
 * - Immunity is per demoralizer ("immune to YOUR attempts", and p.408's
 *   temporary-immunity exception): every attempt, whatever the result, gives
 *   the target "Demoralize Immunity (<caster>)" for 10 minutes, tagged with the
 *   caster's actor UUID (token-synthetic UUID for unlinked tokens, so two
 *   goblins from one world actor stay separate). A target already immune to
 *   this caster is refused before rolling.
 * - Success → frightened 1, critical success → frightened 2 ("becomes", so an
 *   existing higher value is kept), applied after Dice So Nice finishes.
 * - Targets the user doesn't own are handled by a connected GM over the module
 *   socket (GM-routing pattern). Roll dialogs are hidden (macro convention).
 */
export class DemoralizeTool {
	static id = "demoralize";
	static category = "demoralize";
	static enabledDefault = true;

	static _pending = new Map();

	/* -------------------------------------------- */
	/*  Lifecycle                                   */
	/* -------------------------------------------- */

	static init() {
		try {
			const mod = game.modules.get(Manager.id);
			if (!mod.api) mod.api = {};
			mod.api.demoralize = () => this.execute();
		} catch {}
	}

	static ready() {
		game.socket.on(SOCKET_EVENT, this._onSocketMessage.bind(this));
	}

	static _t(key, data) {
		return Manager.localize(`demoralize.${key}`, data);
	}

	/* -------------------------------------------- */
	/*  Pure helpers (exported for tests)           */
	/* -------------------------------------------- */

	/** Lower-cased language slugs of an actor. */
	static languagesOf(actor) {
		const value = actor?.system?.details?.languages?.value;
		return new Set((Array.isArray(value) ? value : []).map((l) => String(l).toLowerCase()));
	}

	static sharesLanguage(caster, target) {
		const mine = this.languagesOf(caster);
		for (const lang of this.languagesOf(target)) if (mine.has(lang)) return true;
		return false;
	}

	static hasGlare(actor) {
		return (actor?.itemTypes?.feat ?? []).some((f) => f.slug === GLARE_SLUG);
	}

	/** Frightened value the outcome grants, or 0. */
	static frightenedFor(outcome) {
		if (outcome === "criticalSuccess") return 2;
		if (outcome === "success") return 1;
		return 0;
	}

	static _isExpired(effect) {
		return !!(effect?.isExpired ?? effect?.system?.expired);
	}

	/** The target's live immunity effect against this caster, or null. */
	static immunityFrom(target, casterUuid) {
		return (
			(target?.itemTypes?.effect ?? []).find(
				(e) => e.flags?.[Manager.id]?.demoralizeImmunity?.casterUuid === casterUuid && !this._isExpired(e)
			) ?? null
		);
	}

	/** First reason the target can't be affected at all, or null. */
	static blockReason(target, traits) {
		if (traits.includes("auditory") && target.hasCondition?.("deafened")) return "deafened";
		if (traits.includes("visual") && target.hasCondition?.("blinded")) return "blinded";
		const immunities = target.attributes?.immunities ?? target.system?.attributes?.immunities ?? [];
		const hit = immunities.find((i) => traits.includes(i.type) || i.type === "frightened");
		return hit ? `immune:${hit.type}` : null;
	}

	/** Complete effect source (full system shape — minimal objects brick sheets). */
	static immunitySource(caster, casterToken) {
		const img = casterToken?.document?.texture?.src || caster.img || DEMORALIZE_IMG;
		return {
			type: "effect",
			name: this._t("immunityName", { name: casterToken?.name ?? caster.name }),
			img,
			system: {
				description: {
					value: `<p>Granted by @UUID[${DEMORALIZE_UUID}]{Demoralize}</p><p>${this._t("immunityText", {
						name: casterToken?.name ?? caster.name
					})}</p>`
				},
				duration: { value: IMMUNITY_MINUTES, unit: "minutes", expiry: "turn-start", sustained: false },
				level: { value: 1 },
				traits: { value: [], rarity: "common" },
				slug: IMMUNITY_SLUG,
				rules: [],
				tokenIcon: { show: true },
				unidentified: false
			},
			flags: {
				pf2e: { rulesSelections: {}, itemGrants: {} },
				[Manager.id]: { demoralizeImmunity: { casterUuid: caster.uuid } }
			}
		};
	}

	/* -------------------------------------------- */
	/*  Entry point                                 */
	/* -------------------------------------------- */

	static _casterToken() {
		const controlled = canvas.tokens?.controlled ?? [];
		if (controlled.length === 1) return controlled[0];
		if (controlled.length > 1) return null;
		return game.user.character?.getActiveTokens?.(false, false)?.[0] ?? null;
	}

	static async execute() {
		try {
			const casterToken = this._casterToken();
			const caster = casterToken?.actor;
			if (!caster?.isOfType?.("creature")) return ui.notifications.warn(this._t("notify.oneCaster"));
			if (!caster.isOwner) return ui.notifications.warn(this._t("notify.notOwner"));

			const targets = [...game.user.targets];
			if (targets.length !== 1) return ui.notifications.warn(this._t("notify.oneTarget"));
			const targetToken = targets[0];
			const target = targetToken.actor;
			if (!target?.isOfType?.("creature")) return ui.notifications.warn(this._t("notify.oneTarget"));
			if (targetToken.id === casterToken.id || target.uuid === caster.uuid) {
				return ui.notifications.warn(this._t("notify.selfTarget"));
			}
			if (!caster.getStatistic?.("intimidation")) return ui.notifications.warn(this._t("notify.noSkill"));

			const distance = casterToken.distanceTo?.(targetToken);
			if (typeof distance === "number" && distance > RANGE_FT) {
				return ui.notifications.warn(this._t("notify.range", { name: targetToken.name, distance, range: RANGE_FT }));
			}

			if (this.immunityFrom(target, caster.uuid)) {
				return ui.notifications.warn(this._t("notify.immune", { target: targetToken.name, caster: casterToken.name }));
			}

			const glare = this.hasGlare(caster);
			const traits = glare ? GLARE_TRAITS : BASE_TRAITS;
			const block = this.blockReason(target, traits);
			if (block) {
				const key = block.startsWith("immune:") ? "immuneTrait" : block;
				return ui.notifications.warn(
					this._t(`notify.${key}`, { target: targetToken.name, trait: block.split(":")[1] ?? "" })
				);
			}

			const unintelligible = !glare && !this.sharesLanguage(caster, target);
			const result = await this._roll(caster, targetToken, glare, unintelligible);
			if (!result) return;

			await this._afterDice(result.message);
			const ops = {
				immunity: this.immunitySource(caster, casterToken),
				frightened: this.frightenedFor(result.outcome)
			};
			const applied = await this._apply(targetToken, ops);
			if (!applied.ok) {
				ui.notifications.warn(this._t(applied.noGm ? "notify.noGm" : "notify.applyFailed", { target: targetToken.name }));
			}
		} catch (error) {
			console.error(`${Manager.id} | demoralize failed`, error);
			ui.notifications.error(this._t("notify.failed"));
		}
	}

	/* -------------------------------------------- */
	/*  Roll                                        */
	/* -------------------------------------------- */

	static _rollNote(glare, unintelligible) {
		if (glare) return this._t("note.glare");
		if (unintelligible) return this._t("note.unintelligible");
		return null;
	}

	static async _roll(caster, targetToken, glare, unintelligible) {
		const action = game.pf2e?.actions?.get?.("demoralize");
		if (!action) {
			ui.notifications.warn(this._t("notify.noSystemAction"));
			return null;
		}
		// A variant with only a traits override keeps the action's name, modifiers
		// (incl. the −4 Unintelligible), notes and roll options.
		const runner = glare ? action.toActionVariant({ traits: GLARE_TRAITS }) : action;
		const noteText = this._rollNote(glare, unintelligible);
		const notes = noteText ? [{ selector: "intimidation", text: noteText }] : [];

		const settings = game.user.flags?.pf2e?.settings;
		const prevCheck = settings?.showCheckDialogs;
		const prevDamage = settings?.showDamageDialogs;
		try {
			if (settings) {
				settings.showCheckDialogs = false;
				settings.showDamageDialogs = false;
			}
			const results = await runner.use({
				actors: [caster],
				target: targetToken,
				rollOptions: unintelligible ? [UNINTELLIGIBLE_OPTION] : [],
				notes
			});
			return results?.[0] ?? null;
		} finally {
			if (settings) {
				if (prevCheck !== undefined) settings.showCheckDialogs = prevCheck;
				if (prevDamage !== undefined) settings.showDamageDialogs = prevDamage;
			}
		}
	}

	static async _afterDice(message) {
		const dsn = game.dice3d;
		if (!message?.id || typeof dsn?.waitFor3DAnimationByMessageID !== "function") return;
		await Promise.race([
			dsn.waitFor3DAnimationByMessageID(message.id).catch(() => null),
			new Promise((r) => setTimeout(r, DICE_TIMEOUT_MS))
		]);
	}

	/* -------------------------------------------- */
	/*  Apply (owner direct / GM routed)            */
	/* -------------------------------------------- */

	static async _apply(targetToken, ops) {
		const tokenDoc = targetToken.document ?? targetToken;
		if (tokenDoc.actor?.isOwner) {
			try {
				return { ok: true, ...(await this._applyOps(tokenDoc.actor, ops)) };
			} catch (error) {
				console.error(`${Manager.id} | demoralize apply failed`, error);
				return { ok: false };
			}
		}
		return this._requestGm(tokenDoc.uuid, ops);
	}

	static async _applyOps(actor, ops) {
		const results = await Promise.allSettled([
			ops.immunity ? actor.createEmbeddedDocuments("Item", [ops.immunity]) : null,
			this._setFrightened(actor, Number(ops.frightened) || 0)
		]);
		const failed = results.filter((r) => r.status === "rejected");
		for (const f of failed) console.error(`${Manager.id} | demoralize apply step failed`, f.reason);
		if (failed.length) throw failed[0].reason;
		return {};
	}

	/** "Becomes frightened N": raise to N, never lower an existing higher value. */
	static async _setFrightened(actor, value) {
		if (value <= 0) return;
		const existing = actor.itemTypes.condition.find((c) => c.slug === "frightened" && !c.isLocked);
		const current = existing?.system?.value?.value ?? 0;
		if (current >= value) return;
		await actor.increaseCondition("frightened", { value: existing ? value - current : value });
	}

	static _requestGm(tokenUuid, ops) {
		return new Promise((resolve) => {
			const gm = game.users.find((u) => u.isGM && u.active);
			if (!gm) return resolve({ ok: false, noGm: true });
			const requestId = foundry.utils.randomID();
			const timer = setTimeout(() => {
				this._pending.delete(requestId);
				resolve({ ok: false, timeout: true });
			}, GM_RESPONSE_TIMEOUT_MS);
			this._pending.set(requestId, { resolve, timer });
			game.socket.emit(
				SOCKET_EVENT,
				{ action: SOCKET_APPLY_REQUEST, requestId, tokenUuid, ops },
				{ recipients: [gm.id] }
			);
		});
	}

	static _onSocketMessage(data, userId) {
		try {
			if (data?.action === SOCKET_APPLY_REQUEST) {
				if (!game.user.isGM) return;
				this._handleGmRequest(data, userId).catch((error) =>
					console.error(`${Manager.id} | demoralize GM request failed`, error)
				);
			} else if (data?.action === SOCKET_APPLY_RESULT) {
				const pending = this._pending.get(data.requestId);
				if (!pending) return;
				clearTimeout(pending.timer);
				this._pending.delete(data.requestId);
				pending.resolve(data.result ?? { ok: false });
			}
		} catch (error) {
			console.error(`${Manager.id} | demoralize socket handler failed`, error);
		}
	}

	static async _handleGmRequest(data, userId) {
		let result = { ok: false };
		try {
			const tokenDoc = await fromUuid(data.tokenUuid);
			const ops = data.ops ?? {};
			// Only accept our own immunity effect + a frightened value of 1 or 2.
			const flag = ops.immunity?.flags?.[Manager.id]?.demoralizeImmunity;
			const safe = {
				immunity: ops.immunity?.type === "effect" && ops.immunity?.system?.slug === IMMUNITY_SLUG && flag ? ops.immunity : null,
				frightened: Math.max(0, Math.min(2, Number(ops.frightened) || 0))
			};
			if (tokenDoc?.actor) result = { ok: true, ...(await this._applyOps(tokenDoc.actor, safe)) };
		} catch (error) {
			console.warn(`${Manager.id} | demoralize: GM could not apply to ${data.tokenUuid}`, error);
		}
		game.socket.emit(
			SOCKET_EVENT,
			{ action: SOCKET_APPLY_RESULT, requestId: data.requestId, result },
			{ recipients: [userId] }
		);
	}
}
