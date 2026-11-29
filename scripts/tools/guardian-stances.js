import { Manager } from "../core/manager.js";

const SOCKET_EVENT = `module.${Manager.id}`;
const SOCKET_ACTION_LOCK = "guardianLockDownApply";
const GM_TIMEOUT_MS = 20000;

const PACK = `Compendium.${Manager.id}.guardian-effects.Item`;
const STANCE_UUID = `${PACK}.GuardHamperStnc1`;
const STANCE_NAME = "Stance: Hampering Stance";
const LOCK_UUID = `${PACK}.GuardLockDown001`;
const LOCK_NAME = "Effect: Lock Down";

const STANCE_SLUG = "stance-hampering-stance";
const LOCK_SLUG = "effect-lock-down";
const HAMPER_FEAT_SLUG = "hampering-stance";
const LOCK_FEAT_SLUG = "lock-down";

const REGION_FLAG = "hamperingStance";
const BEHAVIOR_TYPE = `${Manager.id}.hamperingTerrain`;
const REGION_COLOR = "#c0662b";
const AURA_FEET = 5;

const LOCK_LINK = `<p>@UUID[${LOCK_UUID}]{${LOCK_NAME}}</p>`;

/**
 * Difficult terrain that only hinders ENEMIES of the guardian the region is
 * attached to. Everything else (difficulty values, path recalculation on
 * view/boundary changes, prepareBaseData derivation) is core's own
 * ModifyMovementCost behavior — the only addition is the per-mover filter in
 * `_getTerrainEffects`, which core calls for every token whose movement
 * crosses the region.
 */
const MovementCostBase = foundry.data.regionBehaviors.ModifyMovementCostRegionBehaviorType;
class HamperingTerrainRegionBehaviorType extends MovementCostBase {
	/** @override */
	_getTerrainEffects(token, segment, options) {
		try {
			const region = this.region ?? null;
			let guardian = region?.attachment?.token?.actor ?? null;
			if (!guardian) {
				// Fallback: the actor uuid stamped on the region at creation.
				const uuid = region?.flags?.[Manager.id]?.[REGION_FLAG]?.actorUuid;
				if (uuid) guardian = fromUuidSync(uuid);
			}
			const mover = token?.actor ?? null;
			if (!guardian || !mover) return [];
			if (mover === guardian || mover.uuid === guardian.uuid) return [];
			if (typeof guardian.isEnemyOf !== "function" || !guardian.isEnemyOf(mover)) return [];
		} catch {
			return [];
		}
		return super._getTerrainEffects(token, segment, options);
	}
}

/**
 * Guardian (Pathfinder Battlecry!) helpers for Hampering Stance + Lock Down.
 *
 * 1. Feat copies: Hampering Stance gets `selfEffect` -> "Stance: Hampering
 *    Stance" (so Use applies it, like every system stance; pf2e renders it
 *    as a link under the description); Lock Down gets a description link to
 *    "Effect: Lock Down" and is refused while the guardian isn't in the stance.
 * 2. Hampering Stance terrain: while the stance effect exists, the active GM
 *    keeps one region ATTACHED to each of the guardian's tokens (core v14
 *    region attachment moves it with the token). Its shape is a square ring
 *    of grid squares (all 8 neighbours for a medium token) and its behavior
 *    is `HamperingTerrainRegionBehaviorType` (enemies only). Removing the
 *    stance deletes the regions.
 * 3. Lock Down: visual effect on the enemy; the guardian is its
 *    `system.context.origin.actor` (set by pf2e when dragged from the chat
 *    card/sheet). The active GM removes it at the start of the guardian's
 *    next turn (`pf2e.startTurn`) and removes the guardian's previous Lock
 *    Down whenever a new one is applied. Players dropping it onto an enemy
 *    they don't own are GM-routed (preCreateItem -> socket).
 */
export class GuardianStancesTool {
	static id = "guardian-stances";
	static category = "guardian";
	static enabledDefault = true;

	/** effectUuid -> origin actor uuid, maintained on GM clients. */
	static _locks = new Map();
	/** token uuids with an in-flight region creation (dedupe). */
	static _creating = new Set();
	static _pending = new Map();
	static _noGmWarned = false;

	/* -------------------------------------------- */
	/*  Lifecycle                                   */
	/* -------------------------------------------- */

	static init() {
		// Region behavior types must be registered on every client at init,
		// even when the tool is disabled, so existing regions still validate.
		try {
			const models = CONFIG.RegionBehavior.dataModels ?? {};
			models[BEHAVIOR_TYPE] = HamperingTerrainRegionBehaviorType;
			CONFIG.RegionBehavior.dataModels = models;
			if (CONFIG.RegionBehavior.typeLabels) {
				CONFIG.RegionBehavior.typeLabels[BEHAVIOR_TYPE] = `${Manager.id}.guardianStances.behaviorLabel`;
			}
			if (CONFIG.RegionBehavior.typeIcons) {
				CONFIG.RegionBehavior.typeIcons[BEHAVIOR_TYPE] = "fa-solid fa-shield-halved";
			}
		} catch (error) {
			console.error(`${Manager.id} | guardian-stances behavior registration failed`, error);
		}
	}

	static ready() {
		Hooks.on("preCreateItem", this._onPreCreateItem.bind(this));
		Hooks.on("createItem", this._onCreateItem.bind(this));
		Hooks.on("deleteItem", this._onDeleteItem.bind(this));
		Hooks.on("createToken", this._onCreateToken.bind(this));
		Hooks.on("pf2e.startTurn", this._onStartTurn.bind(this));
		game.socket.on(SOCKET_EVENT, this._onSocket.bind(this));

		if (game.user.isGM) {
			this._patchExistingFeats().catch((error) =>
				console.error(`${Manager.id} | guardian-stances feat patch failed`, error)
			);
			this._seedLocks();
			this._reconcileRegions().catch((error) =>
				console.error(`${Manager.id} | guardian-stances region reconcile failed`, error)
			);
		}
		console.debug(`${Manager.id} | guardian-stances ready`);
	}

	static _isWriter() {
		try {
			return game.user.isActiveGM === true || (game.user.isGM && game.users.activeGM?.id === game.user.id);
		} catch {
			return false;
		}
	}

	/* -------------------------------------------- */
	/*  1. Feat copies (links + selfEffect)         */
	/* -------------------------------------------- */

	static _stripLinks(description) {
		return description.replace(
			/\n?<p>@UUID\[Compendium\.pf2e-vibemodulerp\.guardian-effects\.Item\.[^\]]*\](?:\{[^}]*\})?<\/p>\n?/g,
			""
		);
	}

	/** Idempotent: strip every module link, then append the right one (if any). */
	static _transformDescription(description, link) {
		const stripped = this._stripLinks(description ?? "");
		return link ? `${stripped}\n${link}` : stripped;
	}

	/** Update data for a feat copy, or null when nothing changes. */
	static _featPatch(item) {
		if (item?.type !== "feat") return null;
		const slug = item.system?.slug ?? item.slug ?? null;
		if (slug !== HAMPER_FEAT_SLUG && slug !== LOCK_FEAT_SLUG) return null;
		// Hampering Stance gets NO description link: pf2e already renders the
		// `selfEffect` as a link under the description (a second one doubled it).
		const link = slug === LOCK_FEAT_SLUG ? LOCK_LINK : null;
		const patch = {};
		const description = item.system?.description?.value ?? "";
		const next = this._transformDescription(description, link);
		if (next !== description) patch["system.description.value"] = next;
		// Only fill an EMPTY selfEffect: if a future system version ships its
		// own stance effect, keep the system's.
		if (slug === HAMPER_FEAT_SLUG && !item.system?.selfEffect) {
			patch["system.selfEffect"] = { uuid: STANCE_UUID, name: STANCE_NAME };
		}
		return Object.keys(patch).length ? patch : null;
	}

	static async _patchExistingFeats() {
		for (const actor of game.actors ?? []) {
			const updates = [];
			for (const item of actor.items ?? []) {
				const patch = this._featPatch(item);
				if (patch) updates.push({ _id: item.id, ...patch });
			}
			if (updates.length) await actor.updateEmbeddedDocuments("Item", updates);
		}
	}

	/* -------------------------------------------- */
	/*  preCreateItem: feat patch + Lock Down GM routing */
	/* -------------------------------------------- */

	static _onPreCreateItem(item, data, options, userId) {
		try {
			if (!Manager.isEnabled(this.id) || userId !== game.user.id) return true;
			const patch = this._featPatch(item);
			if (patch) {
				item.updateSource(patch);
				return true;
			}
			if (item?.type !== "effect" || (item.system?.slug ?? item.slug) !== LOCK_SLUG) return true;
			// No origin (dragged straight from the compendium): still allowed,
			// but nothing can auto-remove it — tell the person who dropped it.
			// GM-routed copies carry `vibeRouted` so the GM isn't warned twice.
			const originUuid = this._originOf(item);
			if (!originUuid && !options?.vibeRouted) {
				ui.notifications?.warn?.(Manager.localize("guardianStances.notify.noOrigin"));
			}
			// Requirement: the guardian must be in Hampering Stance.
			if (originUuid && !options?.vibeRouted) {
				let guardian = null;
				try {
					guardian = fromUuidSync(originUuid);
				} catch {}
				if (guardian && !this._hasStance(guardian)) {
					ui.notifications?.warn?.(
						Manager.localize("guardianStances.notify.noStance", { name: guardian.name ?? "" })
					);
					return false;
				}
			}
			const target = item.parent;
			if (!target || target.documentName !== "Actor") return true;
			if (game.user.isGM || target.testUserPermission?.(game.user, "OWNER")) return true;
			// Player dropping Lock Down on an enemy they don't own: the server
			// would reject it, so hand the exact pending data to a GM instead.
			const source = item.toObject();
			delete source._id;
			this._requestGmLock(target, source).catch((error) => {
				console.error(`${Manager.id} | guardian lock-down GM routing failed`, error);
				ui.notifications?.warn?.(Manager.localize("guardianStances.notify.noGm", { name: target.name ?? "" }));
			});
			return false;
		} catch (error) {
			console.error(`${Manager.id} | guardian-stances preCreateItem failed`, error);
			return true;
		}
	}

	static _requestGmLock(target, source) {
		return new Promise((resolve, reject) => {
			const gm = game.users.activeGM ?? game.users.find((u) => u.isGM && u.active);
			if (!gm) {
				reject(new Error("no GM connected"));
				return;
			}
			const requestId = foundry.utils.randomID();
			const timer = setTimeout(() => {
				this._pending.delete(requestId);
				reject(new Error("GM lock-down apply timed out"));
			}, GM_TIMEOUT_MS);
			this._pending.set(requestId, { resolve, reject, timer });
			game.socket.emit(
				SOCKET_EVENT,
				{ action: SOCKET_ACTION_LOCK, requestId, targetUuid: target.uuid, source },
				{ recipients: [gm.id] }
			);
		});
	}

	static _onSocket(data, senderId) {
		try {
			if (data?.action === `${SOCKET_ACTION_LOCK}Result`) {
				const pending = this._pending.get(data.requestId);
				if (!pending) return;
				clearTimeout(pending.timer);
				this._pending.delete(data.requestId);
				if (data.done) pending.resolve(true);
				else pending.reject(new Error(data.error ?? "GM could not apply Lock Down"));
				return;
			}
			if (data?.action !== SOCKET_ACTION_LOCK || !game.user.isGM) return;
			this._handleGmLock(data, senderId);
		} catch (error) {
			console.error(`${Manager.id} | guardian-stances socket failed`, error);
		}
	}

	static async _handleGmLock(data, senderId) {
		let done = false;
		let error = null;
		try {
			const target = await fromUuid(data.targetUuid);
			const source = data.source;
			if (target?.documentName === "Actor" && source?.type === "effect" && source?.system?.slug === LOCK_SLUG) {
				await target.createEmbeddedDocuments("Item", [source], { vibeRouted: true });
				done = true;
			} else error = "invalid Lock Down request";
		} catch (err) {
			error = err?.message ?? String(err);
			console.warn(`${Manager.id} | guardian lock-down GM apply failed`, err);
		}
		try {
			game.socket.emit(
				SOCKET_EVENT,
				{ action: `${SOCKET_ACTION_LOCK}Result`, requestId: data.requestId, done, error },
				{ recipients: [senderId] }
			);
		} catch {}
	}

	/* -------------------------------------------- */
	/*  createItem / deleteItem dispatch            */
	/* -------------------------------------------- */

	static _slugOf(item) {
		return item?.type === "effect" ? (item.system?.slug ?? item.slug ?? null) : null;
	}

	static _onCreateItem(item, options, userId) {
		try {
			if (!Manager.isEnabled(this.id)) return;
			const slug = this._slugOf(item);
			if (slug === LOCK_SLUG) this._onLockCreated(item);
			else if (slug === STANCE_SLUG && this._isWriter()) {
				this._ensureRegions(item.actor).catch((error) =>
					console.error(`${Manager.id} | hampering stance region create failed`, error)
				);
			} else if (slug === STANCE_SLUG && userId === game.user.id && !game.users.activeGM) {
				this._warnNoGm(item.actor);
			}
		} catch (error) {
			console.error(`${Manager.id} | guardian-stances createItem failed`, error);
		}
	}

	static _onDeleteItem(item) {
		try {
			if (!Manager.isEnabled(this.id)) return;
			const slug = this._slugOf(item);
			if (slug === LOCK_SLUG) this._locks.delete(item.uuid);
			else if (slug === STANCE_SLUG && this._isWriter()) {
				const actor = item.actor;
				if (actor && this._hasStance(actor)) return; // another copy still active
				this._removeRegions(actor?.uuid ?? item.parent?.uuid).catch((error) =>
					console.error(`${Manager.id} | hampering stance region delete failed`, error)
				);
			}
		} catch (error) {
			console.error(`${Manager.id} | guardian-stances deleteItem failed`, error);
		}
	}

	/* -------------------------------------------- */
	/*  2. Hampering Stance attached terrain region */
	/* -------------------------------------------- */

	static _hasStance(actor) {
		try {
			return (actor?.items ?? []).some((i) => this._slugOf(i) === STANCE_SLUG);
		} catch {
			return false;
		}
	}

	static _regionFlag(region) {
		try {
			return region?.flags?.[Manager.id]?.[REGION_FLAG] ?? null;
		} catch {
			return null;
		}
	}

	/** Every token of the actor across scenes (linked) or its own token (unlinked). */
	static _tokensFor(actor) {
		if (!actor) return [];
		if (actor.isToken) return actor.token ? [actor.token] : [];
		const tokens = [];
		for (const scene of game.scenes ?? []) {
			for (const token of scene.tokens ?? []) {
				if (token.actorLink && token.actorId === actor.id) tokens.push(token);
			}
		}
		return tokens;
	}

	static async _ensureRegions(actor) {
		if (!actor || !this._hasStance(actor)) return;
		for (const token of this._tokensFor(actor)) await this._ensureRegion(actor, token);
	}

	static async _ensureRegion(actor, token) {
		const scene = token?.parent;
		if (!scene || !token.id) return;
		const exists = (scene.regions ?? []).some((region) => {
			const flag = this._regionFlag(region);
			return flag?.actorUuid === actor.uuid && region._source?.attachment?.token === token.id;
		});
		if (exists || this._creating.has(token.uuid)) return;
		this._creating.add(token.uuid);
		try {
			await scene.createEmbeddedDocuments("Region", [this._regionData(actor, token, scene)]);
		} finally {
			this._creating.delete(token.uuid);
		}
	}

	/**
	 * Square ring of whole grid squares around the token (5 ft = 1 square on
	 * a 5 ft grid -> the 8 neighbours of a medium token, all 4 sides AND the
	 * diagonals). A rectangle attached to the token is moved by core's
	 * attachment code on every token move.
	 */
	static _regionData(actor, token, scene) {
		const size = scene.grid?.size ?? scene.dimensions?.size ?? 100;
		const distance = scene.grid?.distance ?? 5;
		const squares = Math.max(1, Math.ceil(AURA_FEET / distance));
		const { x, y, width, height } = token._source;
		return {
			name: Manager.localize("guardianStances.regionName", { name: actor.name ?? "" }),
			color: REGION_COLOR,
			shapes: [
				{
					type: "rectangle",
					x: x - squares * size,
					y: y - squares * size,
					width: (width + 2 * squares) * size,
					height: (height + 2 * squares) * size,
					rotation: 0,
					hole: false
				}
			],
			attachment: { token: token.id },
			visibility: CONST.REGION_VISIBILITY.ALWAYS,
			locked: true,
			behaviors: [
				{
					type: BEHAVIOR_TYPE,
					name: STANCE_NAME,
					system: { difficulties: { walk: 2 } }
				}
			],
			flags: { [Manager.id]: { [REGION_FLAG]: { actorUuid: actor.uuid } } }
		};
	}

	static async _removeRegions(actorUuid) {
		if (!actorUuid) return;
		for (const scene of game.scenes ?? []) {
			const ids = (scene.regions ?? [])
				.filter((region) => this._regionFlag(region)?.actorUuid === actorUuid)
				.map((region) => region.id);
			if (ids.length) await scene.deleteEmbeddedDocuments("Region", ids);
		}
	}

	static _onCreateToken(tokenDoc) {
		try {
			if (!Manager.isEnabled(this.id) || !this._isWriter()) return;
			const actor = tokenDoc?.actor;
			if (!actor || !this._hasStance(actor)) return;
			this._ensureRegion(actor, tokenDoc).catch((error) =>
				console.error(`${Manager.id} | hampering stance region create (new token) failed`, error)
			);
		} catch (error) {
			console.error(`${Manager.id} | guardian-stances createToken failed`, error);
		}
	}

	/** Ready-time self-heal: drop orphan regions, recreate missing ones. */
	static async _reconcileRegions() {
		if (!this._isWriter()) return;
		for (const scene of game.scenes ?? []) {
			const orphans = [];
			for (const region of scene.regions ?? []) {
				const flag = this._regionFlag(region);
				if (!flag) continue;
				const token = scene.tokens.get(region._source?.attachment?.token ?? "");
				const actor = token?.actor ?? null;
				if (!token || !actor || actor.uuid !== flag.actorUuid || !this._hasStance(actor)) orphans.push(region.id);
			}
			if (orphans.length) await scene.deleteEmbeddedDocuments("Region", orphans);
		}
		for (const actor of game.actors ?? []) {
			if (this._hasStance(actor)) await this._ensureRegions(actor);
		}
	}

	static _warnNoGm(actor) {
		if (this._noGmWarned) return;
		this._noGmWarned = true;
		ui.notifications?.warn?.(Manager.localize("guardianStances.notify.noGmStance", { name: actor?.name ?? "" }));
	}

	/* -------------------------------------------- */
	/*  3. Lock Down cleanup                        */
	/* -------------------------------------------- */

	static _originOf(item) {
		try {
			return item?.system?.context?.origin?.actor ?? null;
		} catch {
			return null;
		}
	}

	static _seedLocks() {
		const scan = (actor) => {
			for (const item of actor?.items ?? []) {
				if (this._slugOf(item) !== LOCK_SLUG) continue;
				const origin = this._originOf(item);
				if (origin) this._locks.set(item.uuid, origin);
			}
		};
		try {
			for (const actor of game.actors ?? []) scan(actor);
			const scenes = new Set([canvas?.scene, game.combat?.scene].filter(Boolean));
			for (const scene of scenes) {
				for (const token of scene.tokens ?? []) if (!token.actorLink) scan(token.actor);
			}
		} catch (error) {
			console.warn(`${Manager.id} | guardian lock-down seed failed`, error);
		}
	}

	static _onLockCreated(item) {
		const origin = this._originOf(item);
		if (!origin || !game.user.isGM) return;
		this._locks.set(item.uuid, origin);
		if (!this._isWriter()) return;
		// One lock per guardian: the newest replaces every older one.
		const stale = [...this._locks].filter(([uuid, o]) => o === origin && uuid !== item.uuid).map(([uuid]) => uuid);
		this._deleteLocks(stale);
	}

	static _onStartTurn(combatant) {
		try {
			if (!Manager.isEnabled(this.id) || !this._isWriter()) return;
			const origin = combatant?.actor?.uuid;
			if (!origin || !this._locks.size) return;
			const mine = [...this._locks].filter(([, o]) => o === origin).map(([uuid]) => uuid);
			this._deleteLocks(mine);
		} catch (error) {
			console.error(`${Manager.id} | guardian lock-down start-turn cleanup failed`, error);
		}
	}

	static _deleteLocks(uuids) {
		for (const uuid of uuids) {
			this._locks.delete(uuid);
			try {
				const item = fromUuidSync(uuid);
				if (item) {
					item.delete().catch((error) =>
						console.debug(`${Manager.id} | guardian lock-down delete skipped`, error?.message ?? error)
					);
				}
			} catch (error) {
				console.debug(`${Manager.id} | guardian lock-down resolve skipped`, error?.message ?? error);
			}
		}
	}
}
