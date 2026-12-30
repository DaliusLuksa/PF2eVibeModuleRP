import { Manager } from "../core/manager.js";
import { ActionTrackerTool } from "./action-tracker.js";

const FEAT_SLUG = "bon-mot";
const RANGE_FT = 30;
const PENDING_TTL_MS = 10000;

/**
 * Bon Mot automation (Player Core 2 skill feat, 1 action).
 *
 * Pressing Use on Bon Mot (Party Hub or anything else that posts the feat's
 * card) needs exactly one ENEMY target within 30 feet of the user's token;
 * otherwise the card is blocked with a warning (nothing posted, nothing
 * logged, not marked used). With a valid target the card posts (the Action
 * Tracker logs Bon Mot once) and the Diplomacy check against the target's
 * Will DC rolls automatically with no dialog, mirroring the card's own
 * `@Check[diplomacy|against:will]` button. The roll is hidden from the
 * Action Tracker so the action isn't counted twice. Effects are NOT applied
 * (user rule: Effect: Bon Mot is applied by hand).
 *
 * Runs on the client that posts the card (it owns the actor).
 */
export class BonMotTool {
	static id = "bon-mot";
	static category = "bon-mot";
	static enabledDefault = true;

	/** actor uuid → {target: TokenPF2e, at} from preCreate, consumed on create. */
	static _pending = new Map();

	static ready() {
		Hooks.on("preCreateChatMessage", this._onPreCreate.bind(this));
		Hooks.on("createChatMessage", this._onCreate.bind(this));
	}

	static _enabled() {
		return Manager.isEnabled?.(this.id) ?? true;
	}

	/** The Bon Mot feat behind a Use card (not its check roll), or null. */
	static _bonMotFromCard(message) {
		const flags = message?.flags?.pf2e ?? {};
		if (flags.context) return null;
		const uuid = flags.origin?.uuid;
		if (!uuid) return null;
		let item = null;
		try {
			item = fromUuidSync(uuid) ?? null;
		} catch {
			return null;
		}
		if (!item?.isOfType?.("feat") || !item.actor) return null;
		return item.slug === FEAT_SLUG ? item : null;
	}

	/** The acting token on the canvas: the card's speaker token, else the actor's first. */
	static _sourceToken(message, actor) {
		const tokenId = message?.speaker?.token;
		const byId = tokenId ? canvas?.tokens?.get(tokenId) : null;
		if (byId?.actor?.uuid === actor.uuid) return byId;
		return actor.getActiveTokens?.(true)?.[0] ?? null;
	}

	static _warn(key, data) {
		ui.notifications.warn(Manager.localize(`bonMot.${key}`, data));
	}

	static _onPreCreate(message, _data, _options, userId) {
		if (userId !== game.user.id || !this._enabled()) return;
		const item = this._bonMotFromCard(message);
		if (!item) return;
		const actor = item.actor;

		const targets = [...game.user.targets];
		if (targets.length !== 1) {
			this._warn("needTarget");
			return false;
		}
		const target = targets[0];
		if (!target.actor || target.actor.uuid === actor.uuid) {
			this._warn("needTarget");
			return false;
		}
		if (!actor.isEnemyOf?.(target.actor)) {
			this._warn("notEnemy", { name: target.name });
			return false;
		}
		const source = this._sourceToken(message, actor);
		if (!source) {
			this._warn("noToken", { name: actor.name });
			return false;
		}
		const distance = source.distanceTo?.(target);
		if (typeof distance === "number" && distance > RANGE_FT) {
			this._warn("outOfRange", { name: target.name, distance, range: RANGE_FT });
			return false;
		}
		this._pending.set(actor.uuid, { target, at: Date.now() });
	}

	static async _onCreate(message, _options, userId) {
		if (userId !== game.user.id || !this._enabled()) return;
		const item = this._bonMotFromCard(message);
		if (!item) return;
		const actor = item.actor;
		const pending = this._pending.get(actor.uuid);
		this._pending.delete(actor.uuid);
		if (!pending || Date.now() - pending.at > PENDING_TTL_MS) return;
		try {
			await this._roll(actor, item, pending.target);
		} catch (error) {
			console.warn(`${Manager.id} | bon-mot: roll failed`, error);
		}
	}

	/** Diplomacy vs the target's Will DC, built like the card's inline check. */
	static async _roll(actor, item, targetToken) {
		const statistic = actor.getStatistic?.("diplomacy");
		const targetActor = targetToken?.actor;
		if (!statistic || !targetActor) return;

		const cost = item.actionCost?.value ?? 1;
		const traits = (item.system?.traits?.value ?? []).filter((t) => t in CONFIG.PF2E.actionTraits);
		const extraRollOptions = [
			`origin:action:slug:${FEAT_SLUG}`,
			`action:${FEAT_SLUG}`,
			`action:cost:${cost}`,
			`self:action:slug:${FEAT_SLUG}`,
			`self:action:cost:${cost}`,
			...traits.map((t) => `self:action:trait:${t}`)
		];
		let label;
		try {
			label = await foundry.applications.handlebars.renderTemplate("systems/pf2e/templates/chat/action/header.hbs", {
				glyph: String(cost),
				subtitle: game.i18n.format("PF2E.ActionsCheck.x", { type: statistic.label }),
				title: item.name
			});
		} catch {
			label = undefined;
		}

		// The card itself is the tracker's Bon Mot entry: hide this roll there.
		try {
			await ActionTrackerTool.suppressNext(actor, { hide: { count: 1, types: ["skill-check"] } });
		} catch (error) {
			console.warn(`${Manager.id} | bon-mot: action tracker suppression failed`, error);
		}

		// Module macro rule: never show roll dialogs.
		const settings = game.user.flags.pf2e?.settings;
		const prev = settings ? settings.showCheckDialogs : null;
		if (settings) settings.showCheckDialogs = false;
		try {
			await statistic.roll({
				skipDialog: true,
				origin: actor,
				target: targetActor,
				item,
				traits,
				extraRollOptions,
				...(label ? { label } : {}),
				dc: {
					slug: "will",
					label: game.i18n.format("PF2E.InlineCheck.DCWithName", { name: targetActor.getStatistic?.("will")?.label ?? "Will" })
				}
			});
		} finally {
			if (settings) settings.showCheckDialogs = prev;
		}
	}
}
