import { Manager } from "../core/manager.js";

const SOCKET_EVENT = `module.${Manager.id}`;
const SOCKET_PATIENT_REQUEST = "treatWoundsPatientRequest";
const SOCKET_PATIENT_RESULT = "treatWoundsPatientResult";
const GM_RESPONSE_TIMEOUT_MS = 20_000;

/** pf2e feat-effects used as immunity markers (same ones the Workbench macro uses). */
const TW_IMMUNITY_UUID = "Compendium.pf2e.feat-effects.Item.Lb4q2bBAgxamtix5";
const BM_IMMUNITY_UUID = "Compendium.pf2e.feat-effects.Item.2XEYQNZTCGpdkyR6";
const TW_IMMUNITY_SLUG = "effect-treat-wounds-immunity";

const MEDIC_USED_NAME = "Medic dedication used";
const BATON_USED_NAME = "Battle Medic's Baton used";

const TOOLKIT_SLUGS = [
	"healer-s-toolkit",
	"healers-toolkit",
	"healers-toolkit-expanded",
	"violet-ray",
	"marvelous-medicines",
	"marvelous-medicines-greater",
	"medkit-commercial",
	"medkit-tactical"
];

/** Medicine DC + flat healing bonus per proficiency tier (index = tier 1..4). */
const TIER_LABELS = ["", "Trained", "Expert", "Master", "Legendary"];
const TIER_HEAL_BONUS = [0, 0, 10, 30, 50];

const DEGREE_LABELS = ["Critical Failure", "Failure", "Success", "Critical Success"];

/**
 * [Vibed] Treat Wounds and Battle Medicine.
 *
 * Module-owned port of the Symon/Workbench "Treat Wounds and Battle Medicine"
 * macro (`xdy-pf2e-workbench.asymonous-benefactor-macros-internal`, "XDY
 * DO_NOT_IMPORT Treat Wounds and Battle Medicine"), with these changes:
 *
 * - Ward Medic: ONE Medicine check (or Assurance) for the whole activity,
 *   its degree applied to every target (up to 2/4/8 by Medicine rank).
 *   Healing / crit-fail damage is rolled per target. Battle Medicine stays
 *   single-target (Ward Medic doesn't cover it).
 * - Fully automatic results per target: risky-surgery damage, healing or
 *   critical-failure damage applied natively via `actor.applyDamage`,
 *   Wounded removed on a Treat Wounds success, immunity effect created.
 *   Unowned targets are GM-routed over the module socket. Chat output is
 *   the original macro's messages (heal/damage rolls with the immunity line).
 * - Combat gate only blocks Treat Wounds when the HEALER is a combatant in
 *   a started encounter (the original blocked it whenever any encounter
 *   anywhere was running, silently forcing Battle Medicine).
 * - Godless Healing / Robust Health are NOT added to the formula: the system
 *   implements them as `healing-received` modifiers predicated on
 *   `action:treat-wounds` / `action:battle-medicine`, applied by
 *   `applyDamage` when those roll options are passed (the original added
 *   them by hand, which double-counts once healing is applied natively).
 * - Battle Medicine checks carry `action:battle-medicine` (not
 *   `action:treat-wounds`), matching the system's own predicates.
 * - Mortal Healing's success→critical success uses a temporary degree-of-
 *   success adjustment (the system's own Treat Wounds action pattern); the
 *   original's `dc.modifiers` is a no-op in current pf2e. Risky Surgery's
 *   +2 and upgrade come from the feat's own rules via the roll option.
 * - Roll dialogs are hidden (module macro convention).
 */
export class TreatWoundsTool {
	static id = "treat-wounds";
	static category = "treat-wounds";
	static enabledDefault = true;

	static _pending = new Map();

	/* -------------------------------------------- */
	/*  Lifecycle                                   */
	/* -------------------------------------------- */

	static init() {
		try {
			const mod = game.modules.get(Manager.id);
			if (!mod.api) mod.api = {};
			mod.api.treatWounds = () => this.execute();
		} catch {}
	}

	static ready() {
		game.socket.on(SOCKET_EVENT, this._onSocketMessage.bind(this));
	}

	static _t(key, data) {
		return Manager.localize(`treatWounds.${key}`, data);
	}

	/* -------------------------------------------- */
	/*  Helpers                                     */
	/* -------------------------------------------- */

	static _hasFeat(actor, slug, name) {
		return actor.itemTypes.feat.some((f) => f.slug === slug && (!name || f.name === name));
	}

	static _hasEquipment(actor, slug, hands) {
		return actor.itemTypes.equipment.some(
			(e) => e.slug === slug && (hands === undefined || e.handsHeld === hands)
		);
	}

	static _findEffect(actor, predicate) {
		return actor.itemTypes.effect.find(predicate) ?? null;
	}

	static _healerInCombat(token) {
		const actorUuid = token.actor?.uuid;
		return game.combats.some(
			(combat) =>
				combat.started &&
				combat.combatants.some((c) => c.tokenId === token.id || (actorUuid && c.actor?.uuid === actorUuid))
		);
	}

	static _dcFor(tier) {
		const pwol = !!game.pf2e?.settings?.variants?.pwol?.enabled;
		return [0, 15, 20, pwol ? 25 : 30, pwol ? 30 : 40][tier];
	}

	static _hasAssurance(actor, skillLabel, slugSuffix) {
		return (
			this._hasFeat(actor, "assurance", `Assurance (${skillLabel})`) ||
			this._hasFeat(actor, `assurance-${slugSuffix}`)
		);
	}

	/* -------------------------------------------- */
	/*  Entry point                                 */
	/* -------------------------------------------- */

	static async execute() {
		try {
			const controlled = canvas.tokens?.controlled ?? [];
			if (controlled.length !== 1) return ui.notifications.warn(this._t("notify.oneHealer"));
			const token = controlled[0];
			const healer = token.actor;
			if (!healer?.isOfType?.("creature")) return ui.notifications.warn(this._t("notify.oneHealer"));
			if (game.user.targets.size < 1) return ui.notifications.warn(this._t("notify.noTargets"));

			const feats = {
				chirurgeon: this._hasFeat(healer, "chirurgeon"),
				naturalMedicine: this._hasFeat(healer, "natural-medicine"),
				battleMedicine: this._hasFeat(healer, "battle-medicine"),
				spellStitcher: this._hasFeat(healer, "spell-stitcher"),
				cleverImproviser: this._hasFeat(healer, "clever-improviser"),
				wardMedic: this._hasFeat(healer, "ward-medic"),
				medicDedication: this._hasFeat(healer, "medic-dedication"),
				riskySurgery: this._hasFeat(healer, "risky-surgery"),
				mortalHealing: this._hasFeat(healer, "mortal-healing"),
				rightHandBlood: this._hasFeat(healer, "right-hand-blood"),
				forensic: this._hasFeat(healer, "forensic-medicine-methodology"),
				builtInTools: this._hasFeat(healer, "built-in-tools"),
				magicHands: this._hasFeat(healer, "magic-hands"),
				continualRecovery: this._hasFeat(healer, "continual-recovery")
			};
			const tmed = (healer.skills?.medicine?.rank ?? 0) > 0;
			if (!tmed && !feats.chirurgeon && !feats.naturalMedicine && !feats.spellStitcher && !feats.cleverImproviser) {
				return ui.notifications.warn(this._t("notify.untrained"));
			}

			const inCombat = this._healerInCombat(token);
			if (inCombat && !feats.battleMedicine) {
				return ui.notifications.warn(this._t("notify.inCombatNoBM", { name: token.name }));
			}

			const selection = await this._promptDialog(token, healer, feats, tmed, inCombat);
			if (!selection) return;
			await this._perform(token, healer, feats, selection);
		} catch (error) {
			console.error(`${Manager.id} | treat-wounds failed`, error);
			ui.notifications.error(this._t("notify.failed"));
		}
	}

	/* -------------------------------------------- */
	/*  Dialog                                      */
	/* -------------------------------------------- */

	static _assuranceSkill(healer, feats, tmed) {
		if (tmed && this._hasAssurance(healer, "Medicine", "medicine")) return healer.skills.medicine;
		if (feats.chirurgeon && this._hasAssurance(healer, "Crafting", "crafting")) return healer.skills.crafting;
		if (feats.naturalMedicine && this._hasAssurance(healer, "Nature", "nature")) return healer.skills.nature;
		if (feats.spellStitcher && this._hasAssurance(healer, "Arcana", "arcana")) return healer.skills.arcana;
		return null;
	}

	/**
	 * Dialog body as an HTMLDivElement: DialogV2 runs STRING content through
	 * `foundry.utils.cleanHTML`, which strips <style> tags (that's why the first
	 * spacing attempt did nothing); a <div> element is trusted as-is. Spacing is
	 * also set inline per row so it survives even without the <style>.
	 */
	static _dialogContent(html) {
		// DialogV2 requires the outer <div> to carry NO attributes ("config.content
		// element must have no attributes"), so class/style live on an inner wrapper.
		const outer = document.createElement("div");
		const div = document.createElement("div");
		outer.append(div);
		div.className = "vibe-treat-wounds-dialog";
		div.style.cssText = "display:flex;flex-direction:column;gap:0.75rem;padding-bottom:0.5rem;";
		div.innerHTML = `<style>
			.vibe-treat-wounds-dialog .form-group { margin: 0; align-items: center; gap: 0.5rem; }
			.vibe-treat-wounds-dialog .form-group label { flex: 1; }
			.vibe-treat-wounds-dialog .form-group select,
			.vibe-treat-wounds-dialog .form-group input[type="number"] { flex: 0 0 55%; }
			.vibe-treat-wounds-dialog p { margin: 0; }
		</style>${html}`;
		for (const row of div.querySelectorAll(".form-group")) row.style.margin = "0";
		return outer;
	}

	static async _promptDialog(token, healer, feats, tmed, inCombat) {
		const hasToolkit = TOOLKIT_SLUGS.some((slug) => this._hasEquipment(healer, slug));
		// A worn or held toolkit is usable; the original flagged worn toolkits as
		// "not held" because `handsHeld` is undefined on worn items.
		const toolkitReady = healer.itemTypes.equipment.some(
			(e) => TOOLKIT_SLUGS.includes(e.slug) && ["worn", "held"].includes(e.system?.equipped?.carryType)
		);
		const batonHeld = this._hasEquipment(healer, "battle-medic-s-baton", 1) || this._hasEquipment(healer, "battle-medics-baton", 1);
		const batonUsed = !!this._findEffect(healer, (e) => e.name === BATON_USED_NAME);
		const assuranceSkill = this._assuranceSkill(healer, feats, tmed);
		const level = healer.system.details.level.value;
		const totalAssurance = assuranceSkill ? 10 + (assuranceSkill.rank * 2 + level) : 0;
		const medic = feats.medicDedication;
		const maxTw = feats.wardMedic ? 2 ** Math.max(0, (healer.skills?.medicine?.rank ?? 1) - 1) : 1;

		const group = (label, input, title = "") =>
			`<div class="form-group"><label${title ? ` data-tooltip="${title}"` : ""}>${label}</label>${input}</div>`;

		const parts = [];
		parts.push(
			`<p>${this._t("dialog.intro", { targets: game.user.targets.size, max: maxTw })}</p>`
		);
		if (!hasToolkit) {
			parts.push(`<p><strong>${this._t("dialog.noToolkit")}</strong></p>`);
			if (feats.builtInTools) {
				parts.push(group("Is Healer's Toolkit one of your Built-In Tools?", `<input type="checkbox" name="useBuiltInTools" checked>`, "Are you wielding, wearing, or adjacent to your innovation?"));
			}
			parts.push(group("Are you using Healing Plaster? <small>(Treat Wounds only)</small>", `<input type="checkbox" name="useHealingPlaster">`, "Healing Plaster is a cantrip which can replace a healer's toolkit for Treat Wounds."));
		}
		if (feats.chirurgeon || feats.naturalMedicine || feats.spellStitcher) {
			const options = [
				feats.chirurgeon ? `<option value="cra">Crafting</option>` : "",
				feats.naturalMedicine ? `<option value="nat">Nature</option>` : "",
				feats.spellStitcher ? `<option value="arc">Arcana</option>` : "",
				tmed ? `<option value="med">Medicine</option>` : ""
			].join("");
			parts.push(group("Treat Wounds Skill:", `<select name="skill">${options}</select>`, "Select the skill you want to use."));
		}
		const actionOptions = [
			!inCombat ? `<option value="tw">Treat Wounds</option>` : "",
			feats.battleMedicine ? `<option value="bm" ${inCombat ? "selected" : ""}>Battle Medicine</option>` : ""
		].join("");
		parts.push(group(this._t("dialog.action"), `<select name="action">${actionOptions}</select>`));
		if (inCombat) parts.push(`<p><small>${this._t("dialog.inCombat", { name: token.name })}</small></p>`);
		if (feats.forensic) parts.push(`<p><small>Forensic Medicine bonus applies when selecting Battle Medicine.</small></p>`);
		if (assuranceSkill) {
			parts.push(group(`Use Assurance? <small>This will beat DC ${totalAssurance}</small>`, `<input type="checkbox" name="assurance">`));
		}
		// Default DC = the highest tier the healer's rank in the used skill allows
		// (untrained via Clever Improviser / Natural Medicine / Spell Stitcher counts
		// as trained, same as the roll). Fallback: Trained DC 15.
		const skillKeys = { med: "medicine", cra: "crafting", arc: "arcana", nat: "nature" };
		const bestTier = (key) => {
			const rank = Number(healer.skills?.[skillKeys[key] ?? "medicine"]?.rank) || 0;
			return Math.min(4, Math.max(1, rank));
		};
		// With a skill dropdown, its first option is the preselected one.
		const firstSkill = feats.chirurgeon ? "cra" : feats.naturalMedicine ? "nat" : feats.spellStitcher ? "arc" : "med";
		const defaultTier = bestTier(firstSkill);
		const dcOptions = [1, 2, 3, 4]
			.map((tier) => {
				const bonus = TIER_HEAL_BONUS[tier] + (medic && tier > 1 ? (tier - 1) * 5 : 0);
				return `<option value="${tier}" ${tier === defaultTier ? "selected" : ""}>${TIER_LABELS[tier]} DC ${this._dcFor(tier)}${bonus ? `, +${bonus} Healing` : ""}</option>`;
			})
			.join("");
		parts.push(group("Medicine DC:", `<select name="tier">${dcOptions}</select>`, "You can't attempt a heal above your proficiency. Attempting to do so downgrades the DC and healing to the highest you're capable of."));
		parts.push(group("DC Modifier:", `<input type="number" name="modifier" value="0">`, "Any circumstance or other DC modifiers at your GM's decision."));
		if (feats.riskySurgery) parts.push(group("Risky Surgery", `<input type="checkbox" name="riskySurgery">`, "Not applied when using Battle Medicine."));
		if (feats.mortalHealing) parts.push(group("Mortal Healing", `<input type="checkbox" name="mortalHealing" checked>`, "Target must not have regained Hit Points from divine magic in the past 24 hours. Not applied when using Battle Medicine."));
		if (feats.rightHandBlood) parts.push(group("Right-Hand Blood", `<input type="checkbox" name="rightHandBlood">`, "Not applied when using Battle Medicine."));
		if (!batonUsed && batonHeld) parts.push(group("Use Battle Medic's Baton:", `<input type="checkbox" name="baton">`, "(Battle Medicine only) The target is immune to your Battle Medicine for one hour instead of 24 hours."));
		if (hasToolkit && !toolkitReady) parts.push(`<p><strong>${this._t("dialog.toolkitStowed")}</strong></p>`);

		const toggleTwOnly = (root) => {
			const isBm = root.querySelector("select[name='action']")?.value === "bm";
			for (const name of ["riskySurgery", "rightHandBlood", "mortalHealing"]) {
				const box = root.querySelector(`input[name='${name}']`);
				if (!box) continue;
				if (isBm) box.checked = false;
				box.disabled = isBm;
			}
		};

		const result = await foundry.applications.api.DialogV2.wait({
			window: { title: this._t("dialog.title") },
			position: { width: 460 },
			content: this._dialogContent(parts.join("")),
			buttons: [
				{
					action: "use",
					label: this._t("dialog.use"),
					icon: "fa-solid fa-hand-holding-medical",
					default: true,
					callback: (event, button) => {
						const el = button.form.elements;
						const checked = (name) => !!el.namedItem(name)?.checked && !el.namedItem(name)?.disabled;
						return {
							action: el.namedItem("action")?.value ?? "tw",
							skill: el.namedItem("skill")?.value ?? "med",
							tier: parseInt(el.namedItem("tier")?.value) || 1,
							modifier: parseInt(el.namedItem("modifier")?.value) || 0,
							assurance: checked("assurance"),
							riskySurgery: checked("riskySurgery"),
							mortalHealing: checked("mortalHealing"),
							rightHandBlood: checked("rightHandBlood"),
							baton: checked("baton"),
							useHealingPlaster: el.namedItem("useHealingPlaster") ? checked("useHealingPlaster") : undefined,
							useBuiltInTools: checked("useBuiltInTools"),
							hasToolkit
						};
					}
				},
				// DialogV2 resolves `callback() ?? action`; return false so Cancel isn't
				// mistaken for a selection.
				{ action: "cancel", label: this._t("dialog.cancel"), icon: "fa-solid fa-xmark", callback: () => false }
			],
			render: (event, dialog) => {
				const root = dialog.element;
				root.querySelector("select[name='action']")?.addEventListener("change", () => toggleTwOnly(root));
				toggleTwOnly(root);
				// Switching the Treat Wounds skill re-picks the best DC for that skill.
				const skillSelect = root.querySelector("select[name='skill']");
				const tierSelect = root.querySelector("select[name='tier']");
				skillSelect?.addEventListener("change", () => {
					if (tierSelect) tierSelect.value = String(bestTier(skillSelect.value));
				});
			},
			rejectClose: false
		});
		return result && typeof result === "object" ? result : null;
	}

	/* -------------------------------------------- */
	/*  Resolution                                  */
	/* -------------------------------------------- */

	static async _perform(token, healer, feats, sel) {
		const useBM = sel.action === "bm";
		const label = useBM ? "Battle Medicine" : "Treat Wounds";

		// Skill + usable tier.
		const skillMap = { med: "medicine", cra: "crafting", arc: "arcana", nat: "nature" };
		const skill = healer.skills?.[skillMap[sel.skill] ?? "medicine"];
		if (!skill) return ui.notifications.warn(this._t("notify.noSkill", { name: token.name }));
		let tier = Math.min(sel.tier, skill.rank ?? 0);
		if ((sel.skill === "arc" || sel.skill === "nat") && tier === 0) tier = 1;
		if (feats.cleverImproviser && tier === 0) tier = 1;
		if (tier === 0) return ui.notifications.warn(this._t("notify.untrainedAction", { name: token.name, action: label }));

		// Tools.
		if (!sel.hasToolkit && !sel.useBuiltInTools) {
			if (useBM) return ui.notifications.warn(this._t("notify.bmNoToolkit"));
			if (!sel.useHealingPlaster && !sel.rightHandBlood) return ui.notifications.warn(this._t("notify.twNoToolkit"));
		}

		// Targets: Ward Medic cap for Treat Wounds, always 1 for Battle Medicine.
		const medRank = healer.skills?.medicine?.rank ?? 1;
		const maxTargets = useBM ? 1 : feats.wardMedic ? 2 ** Math.max(0, medRank - 1) : 1;
		const allTargets = [...game.user.targets];
		if (allTargets.length > maxTargets) {
			return ui.notifications.warn(this._t("notify.tooMany", { count: allTargets.length, action: label, max: maxTargets }));
		}

		const riskySurgery = !useBM && sel.riskySurgery;
		const rightHandBlood = !useBM && sel.rightHandBlood;
		const mortalHealing = !useBM && sel.mortalHealing && !riskySurgery;
		const baton = useBM && sel.baton;
		const level = healer.system.details.level.value;

		// Per-target eligibility (immunity, Medic Dedication bypass).
		const patients = [];
		const skipped = [];
		let medicBypassUsed = false;
		for (const target of allTargets) {
			const actor = target.actor;
			if (!actor?.isOfType?.("creature")) {
				skipped.push({ name: target.name, reason: this._t("notify.invalid") });
				continue;
			}
			if (actor.isDead) {
				skipped.push({ name: target.name, reason: this._t("notify.dead") });
				continue;
			}
			const immune = useBM
				? this._findEffect(actor, (e) => e.name === `Battle Medicine by ${token.name}` || e.name === `Battle Medicine by ${healer.name}`)
				: this._findEffect(actor, (e) => e.name === "Treat Wounds" || e.slug === TW_IMMUNITY_SLUG);
			if (immune) {
				const canBypass =
					useBM && feats.medicDedication && !medicBypassUsed && !this._findEffect(healer, (e) => e.name === MEDIC_USED_NAME);
				if (!canBypass) {
					skipped.push({ name: target.name, reason: this._t("notify.immune", { action: label, healer: token.name }) });
					continue;
				}
				medicBypassUsed = true;
			}
			patients.push(target);
		}
		for (const s of skipped) ui.notifications.warn(`${s.name}: ${s.reason}`);
		if (!patients.length) return ui.notifications.warn(this._t("notify.noEligible", { action: label }));

		const dc = this._dcFor(tier) + sel.modifier;
		const rollOption = useBM ? "action:battle-medicine" : "action:treat-wounds";

		// One check for the whole activity.
		const degree = await this._rollCheck({ healer, skill, dc, sel, riskySurgery, rightHandBlood, mortalHealing, rollOption });
		if (degree === null || degree === undefined) return;

		// Healer-side effects (Medic Dedication bypass, Baton).
		if (medicBypassUsed) {
			const data = await this._effectData(BM_IMMUNITY_UUID);
			data.name = MEDIC_USED_NAME;
			if ((healer.skills?.medicine?.rank ?? 0) > 2) data.system.duration.unit = "hours";
			await healer.createEmbeddedDocuments("Item", [data]);
		}
		if (baton) {
			const data = await this._effectData(BM_IMMUNITY_UUID);
			data.name = BATON_USED_NAME;
			data.system.duration.unit = "minutes";
			data.system.duration.value = 60;
			await healer.createEmbeddedDocuments("Item", [data]);
		}

		// Original-macro chat messages: wait for Dice So Nice to finish the check
		// animation first (same as the Workbench macro's dsnHook).
		await this._afterDice();
		const speaker = ChatMessage.getSpeaker({ token: token.document });

		// Right-Hand Blood: the healer takes 2d8 once for the activity.
		if (rightHandBlood) {
			const rhbRoll = await this._damageRoll("{(2d8)[untyped]}");
			const rhbMsg = await rhbRoll.toMessage({ speaker, flavor: `<strong>Damage Roll: Right-Hand Blood</strong>` });
			await this._waitForDice(rhbMsg);
			await healer.applyDamage({ damage: rhbRoll, token: token.document, rollOptions: new Set([rollOption]) });
		}

		// Spell Stitcher (Magus+), Battle Medicine only.
		let stitcher = 0;
		if (feats.spellStitcher && useBM && healer.itemTypes.effect.some((e) => e.slug === "stance-arcane-cascade")) {
			stitcher = 1;
			if (healer.class?.slug === "magus" && this._hasFeat(healer, "weapon-specialization")) stitcher = 2;
			if (healer.class?.slug === "magus" && this._hasFeat(healer, "greater-weapon-specialization")) stitcher = 3;
		}
		const useMagicHands = !useBM && feats.magicHands;
		const die = useMagicHands ? "d10" : "d8";
		const medicBonus = feats.medicDedication ? (tier - 1) * 5 : 0;
		const flatBase = TIER_HEAL_BONUS[tier] + (useBM && feats.forensic ? level : 0) + (useMagicHands ? level : 0);

		for (const target of patients) {
			const actor = target.actor;
			const hasRobust = this._hasFeat(actor, "robust-health");
			const hasGodless = this._hasFeat(actor, "godless-healing");
			// Robust Health (circumstance, applied by the system) doesn't stack with
			// Medic Dedication's bonus: only add the part of Medic's bonus above it.
			const medicExtra = hasRobust ? Math.max(0, medicBonus - actor.level) : medicBonus;
			const flat = flatBase + medicExtra;

			const ops = { rollOptions: [rollOption], heal: null, damageRoll: null, riskyRoll: null, removeWounded: false, effect: null };

			// Immunity effect (always applied once treated, regardless of result).
			const effect = await this._effectData(useBM ? BM_IMMUNITY_UUID : TW_IMMUNITY_UUID);
			effect.system.tokenIcon ??= {};
			effect.system.tokenIcon.show = true;
			if (useBM) {
				effect.name = `Battle Medicine by ${token.name}`;
				if (feats.forensic || hasGodless || hasRobust) effect.system.duration.unit = "hours";
				if (baton) {
					effect.system.duration.unit = "minutes";
					effect.system.duration.value = 60;
				}
			} else {
				effect.name = "Treat Wounds";
				if (feats.continualRecovery) {
					effect.system.duration.unit = "minutes";
					effect.system.duration.value = 10;
				}
			}
			ops.effect = effect;
			const immunityMessage = `<strong>${target.name}</strong> is now immune to ${effect.name} for ${effect.system.duration.value} ${effect.system.duration.unit}.`;
			const flags = {
				treat_wounds_battle_medicine: {
					id: target.id,
					dos: degree,
					healerId: healer.id,
					healing: 0,
					bmBatonUsed: baton
				}
			};

			if (riskySurgery) {
				const risky = await this._damageRoll("{(1d8)[slashing]}");
				await this._waitForDice(await risky.toMessage({ speaker, flavor: `<strong>Damage Roll: Risky Surgery</strong>` }));
				ops.riskyRoll = risky.toJSON();
			}

			if (degree >= 2 || degree === 0) {
				let roll;
				let rollType;
				if (degree >= 2) {
					const dice = degree === 3 ? `4${die}` : `2${die}`;
					const extra = flat + (degree === 3 ? 2 * stitcher : stitcher);
					roll = await this._damageRoll(`{(${extra > 0 ? `${dice} + ${extra}` : dice})[healing]}`);
					rollType = "Healing";
					ops.heal = roll.total;
					if (!useBM) ops.removeWounded = true;
				} else {
					roll = await this._damageRoll("{(1d8)[untyped]}");
					rollType = "Damage";
					ops.damageRoll = roll.toJSON();
				}
				flags.treat_wounds_battle_medicine.healing = roll.total;
				const message = await roll.toMessage({
					speaker,
					flavor: `<strong>${rollType} Roll: ${label}</strong> (${DEGREE_LABELS[degree]})<br>${immunityMessage}`,
					flags
				});
				// Apply only once the roll's chat message is actually shown (Dice So
				// Nice holds it back until its 3D animation finishes).
				await this._waitForDice(message);
			} else {
				await ChatMessage.create({
					speaker,
					style: CONST.CHAT_MESSAGE_STYLES.OTHER,
					flavor: `No healing done.<br>${immunityMessage}`,
					flags
				});
			}

			const outcome = await this._applyToPatient(target.document, ops);
			if (!outcome.ok) {
				ui.notifications.warn(
					outcome.noGm ? this._t("notify.noGm", { name: target.name }) : this._t("notify.applyFailed", { name: target.name })
				);
			}
		}
	}

	/**
	 * Resolves when Dice So Nice has finished animating this message (it hides the
	 * message until then unless "immediately display chat messages" is on), or
	 * right away without DSN. Timeout guard so a missed hook never stalls healing.
	 */
	static _waitForDice(message) {
		const wait = game.dice3d?.waitFor3DAnimationByMessageID;
		if (!message?.id || typeof wait !== "function") return Promise.resolve();
		return Promise.race([
			wait.call(game.dice3d, message.id).catch(() => null),
			new Promise((resolve) => setTimeout(resolve, 15000))
		]);
	}

	/** Resolves once Dice So Nice has shown the check (or right away without it). */
	static _afterDice() {
		const dsn =
			game.modules.get("dice-so-nice")?.active &&
			!game.settings.get("dice-so-nice", "immediatelyDisplayChatMessages") &&
			game.user.getFlag("dice-so-nice", "settings.enabled") &&
			!game.modules.get("df-manual-rolls")?.active;
		if (!dsn) return Promise.resolve();
		// Timeout guard: the hook may already have fired before we got here.
		return new Promise((resolve) => {
			const id = Hooks.once("diceSoNiceRollComplete", () => resolve());
			setTimeout(() => {
				Hooks.off("diceSoNiceRollComplete", id);
				resolve();
			}, 4000);
		});
	}

	/** Roll the single check; returns degree 0..3 or null if aborted. */
	static async _rollCheck({ healer, skill, dc, sel, riskySurgery, rightHandBlood, mortalHealing, rollOption }) {
		if (sel.assurance) {
			const prof = skill.modifiers.find((m) => m.type === "proficiency")?.modifier ?? 0;
			const CheckRoll = CONFIG.Dice.rolls.find((R) => R.name === "CheckRoll") ?? Roll;
			const roll = await new CheckRoll(`10 + ${prof} + ${rightHandBlood ? 1 : 0}`).evaluate();
			await roll.toMessage({
				speaker: ChatMessage.getSpeaker({ actor: healer }),
				flavor: `<strong>Assurance Roll: ${skill.label}</strong> vs DC ${dc}<br><small>Do not apply any other bonuses, penalties, or modifiers</small>`
			});
			const diff = roll.total - dc;
			let degree = diff >= 10 ? 3 : diff >= 0 ? 2 : diff <= -10 ? 0 : 1;
			if (degree === 2 && (riskySurgery || mortalHealing)) degree = 3;
			return degree;
		}

		const extraRollOptions = [rollOption];
		if (riskySurgery) extraRollOptions.push("risky-surgery");
		if (rightHandBlood) extraRollOptions.push("right-hand-blood");

		const adjustments = (healer.synthetics.degreeOfSuccessAdjustments[skill.slug] ??= []);
		const mortalAdj = mortalHealing ? { adjustments: { success: { label: "Mortal Healing", amount: 1 } } } : null;
		if (mortalAdj) adjustments.push(mortalAdj);

		const settings = game.user.flags?.pf2e?.settings;
		const prevCheck = settings?.showCheckDialogs;
		const prevDamage = settings?.showDamageDialogs;
		try {
			if (settings) {
				settings.showCheckDialogs = false;
				settings.showDamageDialogs = false;
			}
			const roll = await skill.roll({
				dc: { value: dc, visible: true },
				extraRollOptions,
				skipDialog: true
			});
			const degree = roll?.degreeOfSuccess ?? roll?.options?.degreeOfSuccess;
			return Number.isInteger(degree) ? degree : null;
		} finally {
			if (settings) {
				if (prevCheck !== undefined) settings.showCheckDialogs = prevCheck;
				if (prevDamage !== undefined) settings.showDamageDialogs = prevDamage;
			}
			if (mortalAdj) {
				const i = adjustments.indexOf(mortalAdj);
				if (i >= 0) adjustments.splice(i, 1);
			}
		}
	}

	static async _damageRoll(formula) {
		const DamageRoll = CONFIG.Dice.rolls.find((R) => R.name === "DamageRoll");
		return new DamageRoll(formula).evaluate();
	}

	/** Plain, serializable effect source from a pf2e feat-effect (compendium source recorded). */
	static async _effectData(uuid) {
		const doc = await fromUuid(uuid);
		const data = game.items.fromCompendium(doc, { keepId: false });
		data._stats ??= {};
		data._stats.compendiumSource = uuid;
		return data;
	}

	/* -------------------------------------------- */
	/*  Applying results (owner-direct or GM)       */
	/* -------------------------------------------- */

	static async _applyToPatient(tokenDoc, ops) {
		const actor = tokenDoc.actor;
		if (actor?.testUserPermission(game.user, "OWNER")) {
			try {
				return { ok: true, ...(await this._applyOps(tokenDoc, ops)) };
			} catch (error) {
				console.error(`${Manager.id} | treat-wounds apply failed`, error);
				return { ok: false };
			}
		}
		return this._requestGm(tokenDoc.uuid, ops);
	}

	/**
	 * Applies one patient's results in rules order: risky-surgery damage →
	 * healing / crit-fail damage → Wounded removal → immunity effect.
	 * Runs on the requester (owner) or the GM.
	 */
	static async _applyOps(tokenDoc, ops) {
		const actor = tokenDoc.actor;
		const hpOf = () => Number(actor.system?.attributes?.hp?.value) || 0;
		const rollOptions = new Set(ops.rollOptions ?? []);
		const hpBefore = hpOf();
		let wasDying = !!actor.getCondition?.("dying");
		let riskyTaken = 0;

		if (ops.riskyRoll) {
			const before = hpOf();
			await actor.applyDamage({ damage: Roll.fromData(ops.riskyRoll), token: tokenDoc, rollOptions });
			riskyTaken = Math.max(0, before - hpOf());
			wasDying ||= !!actor.getCondition?.("dying");
		}
		if (ops.damageRoll) {
			await actor.applyDamage({ damage: Roll.fromData(ops.damageRoll), token: tokenDoc, rollOptions });
		}
		if (ops.heal) {
			// Same call the chat card's "apply healing" button makes (negative number,
			// IWR skipped); healing-received modifiers (Robust Health, Godless Healing)
			// are added by the system from the action roll option.
			await actor.applyDamage({ damage: -Math.abs(ops.heal), token: tokenDoc, skipIWR: true, rollOptions });
		}

		let woundedRemoved = false;
		if (ops.removeWounded) {
			// Healing a dying PC makes the dying-automation tool swap Dying for
			// Wounded asynchronously; let that settle so the removal sticks.
			if (wasDying) await this._settle(actor);
			const wounded = actor.getCondition?.("wounded");
			if (wounded && !wounded.isLocked) {
				await actor.decreaseCondition("wounded", { forceRemove: true });
				woundedRemoved = true;
			}
		}
		if (ops.effect) await actor.createEmbeddedDocuments("Item", [ops.effect]);
		return { hpBefore, hpAfter: hpOf(), riskyTaken, woundedRemoved };
	}

	static async _settle(actor) {
		const wait = (ms) => new Promise((r) => setTimeout(r, ms));
		for (let i = 0; i < 20 && actor.getCondition?.("dying"); i++) await wait(100);
		await wait(300);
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
				{ action: SOCKET_PATIENT_REQUEST, requestId, tokenUuid, ops },
				{ recipients: [gm.id] }
			);
		});
	}

	static _onSocketMessage(data, userId) {
		try {
			if (data?.action === SOCKET_PATIENT_REQUEST) {
				if (!game.user.isGM) return;
				this._handleGmRequest(data, userId).catch((error) =>
					console.error(`${Manager.id} | treat-wounds GM request failed`, error)
				);
			} else if (data?.action === SOCKET_PATIENT_RESULT) {
				const pending = this._pending.get(data.requestId);
				if (!pending) return;
				clearTimeout(pending.timer);
				this._pending.delete(data.requestId);
				pending.resolve(data.result ?? { ok: false });
			}
		} catch (error) {
			console.error(`${Manager.id} | treat-wounds socket handler failed`, error);
		}
	}

	static async _handleGmRequest(data, userId) {
		let result = { ok: false };
		try {
			const tokenDoc = await fromUuid(data.tokenUuid);
			if (tokenDoc?.actor) result = { ok: true, ...(await this._applyOps(tokenDoc, data.ops ?? {})) };
		} catch (error) {
			console.warn(`${Manager.id} | treat-wounds: GM could not apply to ${data.tokenUuid}`, error);
		}
		game.socket.emit(
			SOCKET_EVENT,
			{ action: SOCKET_PATIENT_RESULT, requestId: data.requestId, result },
			{ recipients: [userId] }
		);
	}
}
