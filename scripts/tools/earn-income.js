import { Manager } from "../core/manager.js";

const DIALOG_ID = "vibe-earn-income";
const PROMPT_TEMPLATE = `modules/${Manager.id}/templates/earn-income-prompt.hbs`;
const RESULT_TEMPLATE = `modules/${Manager.id}/templates/earn-income-result.hbs`;

/** Non-skill statistics offered alongside proficient skills (GM-assigned jobs). */
const EXTRA_STATISTICS = ["perception", "fortitude", "reflex", "will"];

/** Level-based DC table (port of pf2e's private `calculateDC` map, pf2e 8.7.1). */
const DC_BY_LEVEL = new Map([
	[-1, 13], [0, 14], [1, 15], [2, 16], [3, 18], [4, 19], [5, 20], [6, 22], [7, 23], [8, 24],
	[9, 26], [10, 27], [11, 28], [12, 30], [13, 31], [14, 32], [15, 34], [16, 35], [17, 36],
	[18, 38], [19, 39], [20, 40], [21, 42], [22, 44], [23, 46], [24, 48], [25, 50]
]);

/** Income Earned table (verbatim port of `EarnIncomeDialog.REWARDS_BY_LEVEL`). */
function ranks(...values) {
	const [t, e, m, l] = values;
	return { 1: t, 2: e ?? t, 3: m ?? e ?? t, 4: l ?? m ?? e ?? t };
}
const REWARDS_BY_LEVEL = {
	0: { failure: { cp: 1 }, rewards: ranks({ cp: 5 }) },
	1: { failure: { cp: 2 }, rewards: ranks({ sp: 2 }) },
	2: { failure: { cp: 4 }, rewards: ranks({ sp: 3 }) },
	3: { failure: { cp: 8 }, rewards: ranks({ sp: 5 }) },
	4: { failure: { sp: 1 }, rewards: ranks({ sp: 7 }, { sp: 8 }) },
	5: { failure: { sp: 2 }, rewards: ranks({ sp: 9 }, { gp: 1 }) },
	6: { failure: { sp: 3 }, rewards: ranks({ gp: 1, sp: 5 }, { gp: 2 }) },
	7: { failure: { sp: 4 }, rewards: ranks({ gp: 2 }, { gp: 2, sp: 5 }) },
	8: { failure: { sp: 5 }, rewards: ranks({ gp: 2, sp: 5 }, { gp: 3 }) },
	9: { failure: { sp: 6 }, rewards: ranks({ gp: 3 }, { gp: 4 }) },
	10: { failure: { sp: 7 }, rewards: ranks({ gp: 4 }, { gp: 5 }, { gp: 6 }) },
	11: { failure: { sp: 8 }, rewards: ranks({ gp: 5 }, { gp: 6 }, { gp: 8 }) },
	12: { failure: { sp: 9 }, rewards: ranks({ gp: 6 }, { gp: 8 }, { gp: 10 }) },
	13: { failure: { gp: 1 }, rewards: ranks({ gp: 7 }, { gp: 10 }, { gp: 15 }) },
	14: { failure: { gp: 1, sp: 5 }, rewards: ranks({ gp: 8 }, { gp: 15 }, { gp: 20 }) },
	15: { failure: { gp: 2 }, rewards: ranks({ gp: 10 }, { gp: 20 }, { gp: 28 }) },
	16: { failure: { gp: 2, sp: 5 }, rewards: ranks({ gp: 13 }, { gp: 25 }, { gp: 36 }, { gp: 40 }) },
	17: { failure: { gp: 3 }, rewards: ranks({ gp: 15 }, { gp: 30 }, { gp: 45 }, { gp: 55 }) },
	18: { failure: { gp: 4 }, rewards: ranks({ gp: 20 }, { gp: 45 }, { gp: 70 }, { gp: 90 }) },
	19: { failure: { gp: 6 }, rewards: ranks({ gp: 30 }, { gp: 60 }, { gp: 100 }, { gp: 130 }) },
	20: { failure: { gp: 8 }, rewards: ranks({ gp: 40 }, { gp: 75 }, { gp: 150 }, { gp: 200 }) },
	21: { failure: { cp: 0 }, rewards: ranks({ gp: 50 }, { gp: 90 }, { gp: 175 }, { gp: 300 }) }
};

/**
 * [Vibed] Earn Income.
 *
 * Module port of the pf2e system's Earn Income dialog (PF2e Macros pack
 * "Earn Income" → `game.pf2e.actions.earnIncome`). Same window, reward
 * table, DC and result card, plus:
 * - Perception, Fortitude, Reflex and Will in the Skill list (paid by their
 *   proficiency rank, like skills);
 * - the result waits for Dice So Nice to finish the check's dice;
 * - the earned total is added to the character's coins.
 * Roll dialogs are hidden (module macro convention).
 */
export class EarnIncomeTool {
	static id = "earn-income";
	static category = "earn-income";
	static enabledDefault = true;

	static settings = [
		{
			key: "defaults",
			scope: "user",
			config: false,
			type: Object,
			default: { level: 0, days: 1, skill: "" }
		}
	];

	static init() {
		try {
			const mod = game.modules.get(Manager.id);
			if (!mod.api) mod.api = {};
			mod.api.earnIncome = (actor) => this.execute(actor);
		} catch {}
	}

	static _t(key, data) {
		return Manager.localize(`earnIncome.${key}`, data);
	}

	/**
	 * @param {Actor} [actor]
	 * @param {object} [options]
	 * @param {{skill?: string, level?: number, days?: number}} [options.prefill]  Pre-filled values (Job Board)
	 * @param {(values: {skill, level, days}) => Promise<boolean>} [options.beforeRoll]
	 *        Runs when the dialog is submitted, before rolling; returning false cancels the roll.
	 */
	static execute(actor, { prefill = null, beforeRoll = null } = {}) {
		if (!Manager.isEnabled(this.id)) {
			ui.notifications.warn(this._t("notify.disabled"));
			return null;
		}
		actor ??= canvas.tokens?.controlled?.[0]?.actor ?? game.user.character;
		if (!actor?.isOfType?.("character")) {
			ui.notifications.error(this._t("notify.noCharacter"));
			return null;
		}
		foundry.applications.instances.get(DIALOG_ID)?.close();
		return new EarnIncomeDialog({ actor, prefill, beforeRoll }).render({ force: true });
	}

	/* -------------------------------------------- */
	/*  Data helpers                                */
	/* -------------------------------------------- */

	static defaults() {
		const saved = Manager.setting(this.id, "defaults") ?? {};
		return {
			level: Math.clamp(Number(saved.level) || 0, 0, 20),
			days: Math.max(Number(saved.days) || 1, 1),
			skill: typeof saved.skill === "string" ? saved.skill : ""
		};
	}

	/** Proficient skills (system order) followed by Perception and the saves. */
	static statisticOptions(actor) {
		const options = Object.values(actor.skills ?? {})
			.filter((s) => s.proficient)
			.map((s) => ({ value: s.slug, label: s.label }));
		for (const slug of EXTRA_STATISTICS) {
			const stat = actor.getStatistic(slug);
			if (stat?.proficient) options.push({ value: slug, label: stat.label });
		}
		return options;
	}

	static calculateDC(level) {
		const pwol = !!game.pf2e?.settings?.variants?.pwol?.enabled;
		const base = DC_BY_LEVEL.get(level) ?? 14;
		return pwol ? base - Math.max(level, 0) : base;
	}

	static _incomeForLevel(level) {
		const Coins = game.pf2e.Coins;
		const entry = REWARDS_BY_LEVEL[Math.clamp(level, 0, 21)];
		return { failure: new Coins(entry.failure), rewards: entry.rewards };
	}

	/** Port of the system's `#n` reward calculation (degree: 0..3). */
	static calculateIncome({ actor, statistic, level, days, degree }) {
		const Coins = game.pf2e.Coins;
		const rank = Math.clamp(statistic.rank ?? 0, 1, 4);
		const experienced = actor.itemTypes.feat.find((f) => f.slug === "experienced-professional");
		// Experienced Professional (Lore only): critical failure becomes failure, failure pays double.
		if (degree === 0 && statistic.lore && experienced) degree = 1;
		let perDay;
		switch (degree) {
			case 3:
				perDay = new Coins(this._incomeForLevel(level + 1).rewards[rank]);
				break;
			case 2:
				perDay = new Coins(this._incomeForLevel(level).rewards[rank]);
				break;
			case 1: {
				const failure = this._incomeForLevel(level).failure;
				perDay = experienced && statistic.lore ? failure.scale(2) : failure;
				break;
			}
			default:
				perDay = new Coins();
		}
		return { perDay, total: perDay.scale(days) };
	}

	static _waitForDice(message) {
		const wait = game.dice3d?.waitFor3DAnimationByMessageID;
		if (!message?.id || typeof wait !== "function") return Promise.resolve();
		return Promise.race([
			wait.call(game.dice3d, message.id).catch(() => null),
			new Promise((resolve) => setTimeout(resolve, 15_000))
		]);
	}

	static _coinsObject(coins) {
		return { pp: coins.pp ?? 0, gp: coins.gp ?? 0, sp: coins.sp ?? 0, cp: coins.cp ?? 0 };
	}

	/* -------------------------------------------- */
	/*  Roll flow                                   */
	/* -------------------------------------------- */

	static async roll(actor, { skill, level, days }) {
		const statistic = actor.getStatistic(skill);
		if (!statistic?.proficient) throw new Error(`Earn Income: statistic "${skill}" not found`);
		await game.settings.set(Manager.id, `${this.id}.defaults`, { level, days, skill });

		const dc = this.calculateDC(level);
		const label = await foundry.applications.handlebars.renderTemplate("systems/pf2e/templates/chat/action/header.hbs", {
			glyph: null,
			subtitle: game.i18n.format("PF2E.ActionsCheck.x", { type: statistic.label }),
			title: "PF2E.Actions.EarnIncome.Title"
		});

		let checkMessage = null;
		let roll = null;
		let prevCheck;
		try {
			prevCheck = game.user.flags.pf2e.settings.showCheckDialogs;
			game.user.flags.pf2e.settings.showCheckDialogs = false;
		} catch {}
		try {
			roll = await statistic.roll({
				skipDialog: true,
				action: "earn-income",
				dc,
				label,
				traits: ["downtime"],
				callback: (_roll, _outcome, message) => {
					checkMessage = message ?? null;
				}
			});
		} finally {
			try {
				if (prevCheck !== undefined) game.user.flags.pf2e.settings.showCheckDialogs = prevCheck;
			} catch {}
		}
		if (!roll) return;

		// Wait for the check's 3D dice before revealing the result.
		await this._waitForDice(checkMessage);

		const degree = typeof roll.degreeOfSuccess === "number" ? roll.degreeOfSuccess : this._degreeFromTotal(roll, dc);
		const reward = this.calculateIncome({ actor, statistic, level, days, degree });

		let added = null;
		if (reward.total.copperValue > 0) {
			try {
				await actor.inventory.addCurrency(this._coinsObject(reward.total));
				added = this._t("result.added", { coins: reward.total.toString(), name: actor.name });
			} catch (error) {
				console.error(`${Manager.id} | earn-income addCurrency failed`, error);
				added = this._t("result.notAdded", { name: actor.name });
				ui.notifications.error(this._t("notify.addFailed", { name: actor.name }));
			}
		}

		const content = await foundry.applications.handlebars.renderTemplate(RESULT_TEMPLATE, {
			level,
			days,
			reward,
			added,
			systemId: "pf2e"
		});
		await ChatMessage.create({ content, speaker: ChatMessage.getSpeaker({ actor }) });
	}

	/** Fallback degree (natural 20/1 bump) when the roll carries none. */
	static _degreeFromTotal(roll, dc) {
		const total = roll.total ?? 0;
		let degree = total >= dc + 10 ? 3 : total >= dc ? 2 : total <= dc - 10 ? 0 : 1;
		const die = roll.dice?.[0]?.total;
		if (die === 20) degree = Math.min(degree + 1, 3);
		else if (die === 1) degree = Math.max(degree - 1, 0);
		return degree;
	}
}

/* -------------------------------------------- */
/*  Dialog (port of pf2e EarnIncomeDialog)      */
/* -------------------------------------------- */

const { HandlebarsApplicationMixin, ApplicationV2 } = foundry.applications.api;

class EarnIncomeDialog extends HandlebarsApplicationMixin(ApplicationV2) {
	constructor(options) {
		super(options);
		this.actor = options.actor;
		this.prefill = options.prefill ?? null;
		this.beforeRoll = typeof options.beforeRoll === "function" ? options.beforeRoll : null;
	}

	static DEFAULT_OPTIONS = {
		id: DIALOG_ID,
		tag: "form",
		window: {
			icon: "fa-solid fa-hand-holding-circle-dollar",
			title: "PF2E.Actions.EarnIncome.Title",
			contentClasses: ["standard-form"]
		},
		position: { width: 480 },
		actions: { cancel: EarnIncomeDialog.#onCancel },
		form: { closeOnSubmit: false, handler: EarnIncomeDialog.#onSubmit }
	};

	static PARTS = {
		prompt: { template: PROMPT_TEMPLATE, templates: [RESULT_TEMPLATE], root: true },
		footer: { template: "templates/generic/form-footer.hbs" }
	};

	async _prepareContext(options) {
		const context = await super._prepareContext(options);
		return Object.assign(context, {
			maxLevel: Math.min(this.actor.level, 20),
			defaults: { ...EarnIncomeTool.defaults(), ...(this.prefill ?? {}) },
			skillOptions: EarnIncomeTool.statisticOptions(this.actor),
			buttons: [
				{ type: "submit", icon: "fa-solid fa-dice-d20", label: "PF2E.Roll.Roll", default: true },
				{ type: "button", icon: "fa-solid fa-times", label: "Cancel", action: "cancel" }
			]
		});
	}

	static async #onSubmit(_event, _form, formData) {
		const data = formData.object;
		const level = Number(data.level) || 0;
		const days = Number(data.days) || 1;
		const skill = (typeof data.skill === "string" && data.skill) || null;
		if (!skill) {
			ui.notifications.warn(EarnIncomeTool._t("notify.noSkill"));
			return;
		}
		// Job Board hook: e.g. claim the job first; false = don't roll (dialog stays open).
		if (this.beforeRoll) {
			let proceed = false;
			try {
				proceed = await this.beforeRoll({ skill, level, days });
			} catch (error) {
				console.error(`${Manager.id} | earn-income beforeRoll failed`, error);
			}
			if (!proceed) return;
		}
		// Close right away: closeOnSubmit would only close after the whole
		// handler (roll + Dice So Nice wait + coins) has finished.
		this.close();
		try {
			await EarnIncomeTool.roll(this.actor, { skill, level, days });
		} catch (error) {
			console.error(`${Manager.id} | earn-income roll failed`, error);
			ui.notifications.error(EarnIncomeTool._t("notify.rollFailed"));
		}
	}

	static #onCancel() {
		return this.close();
	}
}
