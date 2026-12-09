import { Manager } from "../core/manager.js";
import { ActionTrackerTool } from "./action-tracker.js";

const IMAGE = "modules/pf2e-vibemodulerp/img/fallen-cant-get-up.webp";
const SOUND = "modules/pf2e-vibemodulerp/sounds/fallen-cant-get-up.ogg";
const FLAG = "proneReminder";
const SOCKET_EVENT = `module.${Manager.id}`;
const SOCKET_DELETE = "proneReminderDelete";

/**
 * Conditions that stop a creature from Standing (Player Core pp.444-446):
 * immobilized = no move actions (Stand has the move trait); grabbed and
 * restrained give immobilized; paralyzed, petrified and unconscious can't act.
 */
const BLOCKING = ["immobilized", "grabbed", "restrained", "paralyzed", "petrified", "unconscious"];

/**
 * "I have fallen and I can't get up!" — Prone reminder.
 *
 * At the start of any combatant's turn the active GM posts a public chat card
 * (text, looping animation, "Get Up!" button, optional sound played once on
 * creation via the message's `sound` field) when that creature is Prone.
 * The button works for the creature's owner, only during that same turn:
 * it removes Prone and logs Stand (1 action, or Kip Up as a free action)
 * in the Action Tracker.
 */
export class ProneReminderTool {
	static id = "prone-reminder";
	static category = "prone-reminder";
	static enabledDefault = true;
	static settings = [
		{ key: "sound", type: Boolean, default: true, scope: "world" }
	];

	static ready() {
		Hooks.on("pf2e.startTurn", this._onStartTurn.bind(this));
		Hooks.on("renderChatMessageHTML", this._onRenderChatMessage.bind(this));
		game.socket.on(SOCKET_EVENT, this._onSocketMessage.bind(this));
	}

	static _soundOn() {
		try {
			return Manager.setting(this.id, "sound") !== false;
		} catch {
			return true;
		}
	}

	static _isProne(actor) {
		return !!actor?.hasCondition?.("prone");
	}

	/** Why this actor can't Stand right now, or null. */
	static _blockedReason(actor) {
		if (!actor) return "missing";
		if (actor.isDead) return "dead";
		const hp = actor.hitPoints ?? actor.system?.attributes?.hp;
		if (hp && hp.max > 0 && hp.value <= 0) return "dead";
		for (const slug of BLOCKING) if (actor.hasCondition?.(slug)) return slug;
		return null;
	}

	static _hasKipUp(actor) {
		return (actor?.itemTypes?.feat ?? []).some((feat) => feat.slug === "kip-up");
	}

	/* -------------------------------------------- */
	/*  Turn start (active GM)                      */
	/* -------------------------------------------- */

	static async _onStartTurn(combatant, encounter) {
		if (!game.user.isActiveGM) return;
		const actor = combatant?.actor;
		if (!actor || combatant.defeated || combatant.hidden) return;
		if (!this._isProne(actor) || this._blockedReason(actor)) return;
		const combat = encounter ?? combatant.parent;
		try {
			await ChatMessage.create({
				speaker: ChatMessage.getSpeaker({ actor, token: combatant.token }),
				content: this._content(),
				sound: this._soundOn() ? SOUND : null,
				flags: {
					[Manager.id]: {
						actionTracker: { hide: true },
						[FLAG]: {
							actorUuid: actor.uuid,
							combatId: combat?.id ?? null,
							combatantId: combatant.id,
							round: combat?.round ?? null
						}
					}
				}
			});
		} catch (error) {
			console.error(`${Manager.id} | prone-reminder: chat card failed`, error);
		}
	}

	static _content() {
		const text = Manager.localize("proneReminder.text");
		const button = Manager.localize("proneReminder.button");
		return `<div class="vibe-prone-reminder">`
			+ `<p style="margin:0 0 0.35rem;font-weight:bold;font-size:1.1em;">${text}</p>`
			+ `<img src="${IMAGE}" alt="" style="display:block;width:100%;height:auto;border:0;margin:0 0 0.35rem;">`
			+ `<button type="button" data-vibe-prone-getup>${button}</button>`
			+ `</div>`;
	}

	/* -------------------------------------------- */
	/*  Button                                      */
	/* -------------------------------------------- */

	/** The card's turn is still running (same combat, round and combatant). */
	static _isCurrentTurn(data) {
		const combat = game.combats?.get(data?.combatId);
		return !!combat?.started && combat.round === data.round && combat.combatant?.id === data.combatantId;
	}

	static _onRenderChatMessage(message, html) {
		const data = message.getFlag?.(Manager.id, FLAG);
		if (!data) return;
		const root = html instanceof HTMLElement ? html : html?.[0];
		const button = root?.querySelector?.("button[data-vibe-prone-getup]");
		if (!button) return;
		const actor = fromUuidSync(data.actorUuid);
		if (!actor?.isOwner) {
			button.disabled = true;
			button.dataset.tooltip = Manager.localize("proneReminder.notOwner");
			return;
		}
		if (!this._isCurrentTurn(data) || !this._isProne(actor)) {
			button.disabled = true;
			return;
		}
		button.addEventListener("click", (event) => {
			event.preventDefault();
			event.stopPropagation();
			this._getUp(message, data, button);
		});
	}

	static async _getUp(message, data, button) {
		if (button.disabled) return;
		button.disabled = true;
		const actor = await fromUuid(data.actorUuid);
		if (!actor?.isOwner) return;
		if (!this._isCurrentTurn(data)) {
			ui.notifications.warn(Manager.localize("proneReminder.turnOver"));
			return;
		}
		if (!this._isProne(actor)) {
			ui.notifications.info(Manager.localize("proneReminder.notProne", { name: actor.name }));
			return;
		}
		const blocked = this._blockedReason(actor);
		if (blocked) {
			ui.notifications.warn(Manager.localize("proneReminder.blocked", { name: actor.name }));
			button.disabled = false;
			return;
		}
		try {
			await actor.toggleCondition("prone");
		} catch (error) {
			console.error(`${Manager.id} | prone-reminder: removing Prone failed`, error);
		}
		if (this._isProne(actor)) {
			ui.notifications.warn(Manager.localize("proneReminder.failed", { name: actor.name }));
			button.disabled = false;
			return;
		}
		const kipUp = this._hasKipUp(actor);
		const entry = kipUp
			? { name: Manager.localize("proneReminder.kipUp"), cost: 0, icon: { fa: "fa-bolt" } }
			: { name: Manager.localize("proneReminder.stand"), cost: 1, icon: { fa: "fa-person-arrow-up-from-line" } };
		ActionTrackerTool.logExternal?.(actor, entry)?.catch?.((error) =>
			console.warn(`${Manager.id} | prone-reminder: action tracker log failed`, error)
		);
		this._deleteCard(message);
	}

	/* -------------------------------------------- */
	/*  Card deletion (players via the active GM)   */
	/* -------------------------------------------- */

	/** Remove the card after standing up. Players can't delete the GM's message, so they ask the GM. */
	static _deleteCard(message) {
		if (!message?.id || !game.messages.has(message.id)) return;
		if (message.canUserModify?.(game.user, "delete")) {
			message.delete().catch((error) => console.warn(`${Manager.id} | prone-reminder: deleting the card failed`, error));
			return;
		}
		const gm = game.users.activeGM ?? game.users.find((u) => u.isGM && u.active);
		if (!gm) return;
		game.socket.emit(SOCKET_EVENT, { action: SOCKET_DELETE, messageId: message.id }, { recipients: [gm.id] });
	}

	static _onSocketMessage(payload, userId) {
		if (payload?.action !== SOCKET_DELETE || !game.user.isGM) return;
		const message = game.messages.get(payload.messageId);
		const data = message?.getFlag?.(Manager.id, FLAG);
		if (!data) return;
		const user = game.users.get(userId);
		const actor = fromUuidSync(data.actorUuid);
		// Only the creature's owner may remove its card.
		if (!user || !actor?.testUserPermission?.(user, "OWNER")) return;
		message.delete().catch((error) => console.warn(`${Manager.id} | prone-reminder: deleting the card failed`, error));
	}
}
