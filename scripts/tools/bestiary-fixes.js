import { Manager } from "../core/manager.js";

const BT_ID = "pf2e-bestiary-tracking";
const CREATURE_TYPES = new Set([`${BT_ID}.creature`, `${BT_ID}.npc`]);
const SOCKET_EVENT = `module.${Manager.id}`;
const SOCKET_ADD = "bestiaryAutoAdd";
const SOCKET_ADD_RESULT = "bestiaryAutoAddResult";
const SOCKET_UNHIDE = "bestiaryUnhide";
const SOCKET_UNHIDE_RESULT = "bestiaryUnhideResult";
const REQUEST_TIMEOUT_MS = 15000;
/** Update option on our own sync writes, so they don't start another sync round. */
const SYNC_OPTION = "vibeBestiarySync";

/** Boolean leaves that mean "shown to the players". */
const REVEAL_KEYS = new Set(["revealed", "valueRevealed", "damageStatsRevealed"]);
/** Top-level page data that is never synced (per-entry notes, links, image, RK history). */
const SKIP_ROOTS = new Set(["notes", "pcData", "recallKnowledge", "imageState", "actorState"]);
/** Collections keyed by item / spellcasting-entry ids: matched by label when the ids differ. */
const ID_COLLECTIONS = [
	/^attacks$/,
	/^actions$/,
	/^passives$/,
	/^spells\.entries$/,
	/^spells\.entries\.[^.]+\.levels\.[^.]+\.spells$/
];
/** Actor item types that describe what the creature can do (conditions / effects / gear are left out). */
const FP_ITEM_TYPES = new Set(["melee", "action", "spell", "lore", "spellcastingEntry"]);

const isObject = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const getPath = (obj, path) => path.split(".").reduce((o, k) => (o == null ? undefined : o[k]), obj);

/* -------------------------------------------- */
/*  Pure helpers (exported for the Node tests)   */
/* -------------------------------------------- */

/** JSON with sorted object keys, so equal data always gives the same string. */
export function stableStringify(value) {
	if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
	if (isObject(value)) {
		return `{${Object.keys(value).sort().filter((k) => value[k] !== undefined)
			.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(",")}}`;
	}
	return JSON.stringify(value ?? null);
}

/**
 * Stat fingerprint of an actor from its SOURCE data (`actor._source`): never includes
 * current HP, conditions or effects, so a damaged / frightened copy still counts as the
 * same creature. Two same-name actors with different fingerprints get separate entries.
 */
export function actorFingerprint(source) {
	const s = source?.system ?? {};
	const traits = s.traits ?? {};
	const items = (source?.items ?? [])
		.filter((i) => FP_ITEM_TYPES.has(i?.type))
		.map((i) => `${i.type}:${i.name}${i.type === "lore" ? `:${i.system?.mod?.value ?? ""}` : ""}`)
		.sort();
	return stableStringify({
		type: source?.type,
		level: getPath(s, "details.level.value"),
		adjustment: getPath(s, "attributes.adjustment") ?? null,
		ac: getPath(s, "attributes.ac.value"),
		hp: getPath(s, "attributes.hp.max"),
		immunities: getPath(s, "attributes.immunities") ?? [],
		weaknesses: getPath(s, "attributes.weaknesses") ?? [],
		resistances: getPath(s, "attributes.resistances") ?? [],
		speed: getPath(s, "attributes.speed") ?? null,
		movement: s.movement ?? null,
		perception: s.perception ?? null,
		initiative: s.initiative ?? null,
		saves: s.saves ?? null,
		abilities: s.abilities ?? null,
		skills: s.skills ?? null,
		traits: {
			value: [...(traits.value ?? [])].map(String).sort(),
			rarity: traits.rarity ?? null,
			size: traits.size?.value ?? traits.size ?? null
		},
		items
	});
}

/** Every revealed flag of a page's system data, as path segment arrays (fake entries skipped). */
export function collectReveals(system) {
	const out = [];
	const walk = (node, prefix) => {
		for (const [key, value] of Object.entries(node ?? {})) {
			if (!prefix.length && SKIP_ROOTS.has(key)) continue;
			if (key === "fake") continue; // GM misinformation (e.g. spells.fake) stays per entry
			if (REVEAL_KEYS.has(key)) {
				if (value === true) out.push([...prefix, key]);
				continue;
			}
			if (isObject(value) && value.fake !== true) walk(value, [...prefix, key]);
		}
	};
	walk(system, []);
	return out;
}

/** Match key of an id-keyed entry (attack / action / passive / spell by label, spellcasting entry by tradition + category). */
function identityOf(entry) {
	if (!isObject(entry)) return null;
	if (typeof entry.tradition === "string" && typeof entry.category === "string") return `entry:${entry.tradition}|${entry.category}`;
	if (typeof entry.label === "string" && entry.label) return `label:${entry.label}`;
	return null;
}

/**
 * The same reveal flag on another page: same keys first (skills, traits, IWR, senses …
 * are keyed by slug), label fallback inside id-keyed collections. Null when the other
 * page has no such entry (skipped silently).
 */
export function mapRevealPath(segs, sourceSystem, targetSystem) {
	let s = sourceSystem;
	let t = targetSystem;
	const out = [];
	for (let i = 0; i < segs.length; i++) {
		const key = segs[i];
		if (!isObject(t)) return null;
		if (i === segs.length - 1) return typeof t[key] === "boolean" ? [...out, key] : null;
		const sNext = s?.[key];
		let tKey = key;
		if (!isObject(t[key])) {
			if (!ID_COLLECTIONS.some((re) => re.test(segs.slice(0, i).join(".")))) return null;
			const id = identityOf(sNext);
			if (!id) return null;
			tKey = Object.keys(t).find((k) => isObject(t[k]) && t[k].fake !== true && identityOf(t[k]) === id);
			if (!tKey) return null;
		}
		// `fake: true` marks GM misinformation; `spells.fake` is a sub-object, not that flag.
		if (t[tKey].fake === true) return null;
		out.push(tKey);
		s = sNext;
		t = t[tKey];
	}
	return null;
}

/** `{ "system.<path>": true }` for every flag revealed on any source page and still hidden on the target. */
export function buildSyncUpdate(sourceSystems, targetSystem) {
	const update = {};
	for (const source of sourceSystems) {
		for (const segs of collectReveals(source)) {
			const mapped = mapRevealPath(segs, source, targetSystem);
			if (!mapped || getPath(targetSystem, mapped.join(".")) === true) continue;
			update[`system.${mapped.join(".")}`] = true;
		}
	}
	return update;
}

/** True when an update diff turns any reveal flag on (nested or dotted keys). */
export function hasRevealTrue(changes) {
	const walk = (node) => {
		for (const [key, value] of Object.entries(node ?? {})) {
			const last = key.split(".").pop();
			if (REVEAL_KEYS.has(last) && value === true) return true;
			if (isObject(value) && walk(value)) return true;
		}
		return false;
	};
	return walk(changes);
}

/**
 * PF2E Bestiary Tracking fixes (Bestiary Tracking itself is never modified).
 *
 * 1. Same-name variants: Bestiary Tracking's "same name = same creature" match
 *    (`actorBelongs`) only counts when the two actors also have the same stats
 *    (`actorFingerprint`), so a variant with other immunities gets its own entry.
 * 2. Reveal sync: entries with the same creature name share what is revealed —
 *    a new entry gets everything already revealed on the others, and every later
 *    reveal is copied to the others (entries the other page doesn't have are skipped).
 * 3. Silent auto-add: a creature with no entry is added in the background (by the GM,
 *    with Bestiary Tracking's own add code) when a player double-clicks it, when our
 *    Recall Knowledge / Exploit Vulnerability tools target it, and when it joins a
 *    combat that already started (Bestiary Tracking only registers combatants that
 *    were there at the start).
 * 4. Double-click: players can open the Bestiary even when the token's own permission
 *    override hides it from them (no permissions are changed).
 */
export class BestiaryFixesTool {
	static id = "bestiary-fixes";
	static category = "bestiary-fixes";
	static enabledDefault = true;

	static _fingerprints = new Map();
	static _pending = new Map();
	static _addQueue = Promise.resolve();
	static _muted = [];

	static init() {
		Hooks.once("i18nInit", () => {
			if (this._active()) this._patchDataModels();
		});
		// Placeables copy their permission / click functions when they are drawn,
		// so the patch must be in place before the canvas (setup runs right before it).
		Hooks.once("setup", () => {
			if (this._active()) this._patchTokenClicks();
		});
		try {
			const mod = game.modules.get(Manager.id);
			if (!mod.api) mod.api = {};
			mod.api.bestiaryEnsureEntry = (token) => this.ensureEntry(token);
			mod.api.bestiaryResolveEntry = (token, options) => this.resolveEntry(token, options);
		} catch {}
	}

	static ready() {
		if (!game.modules.get(BT_ID)?.active) return;
		game.socket.on(SOCKET_EVENT, this._onSocketMessage.bind(this));
		const forget = (doc) => {
			if (doc?.uuid) this._fingerprints.delete(doc.uuid);
		};
		Hooks.on("updateActor", forget);
		Hooks.on("deleteActor", forget);
		for (const hook of ["createItem", "updateItem", "deleteItem"]) {
			Hooks.on(hook, (item) => forget(item?.parent));
		}
		Hooks.on("createJournalEntryPage", this._onCreatePage.bind(this));
		Hooks.on("updateJournalEntryPage", this._onUpdatePage.bind(this));
		Hooks.on("createCombatant", this._onCreateCombatant.bind(this));
	}

	static _active() {
		try {
			return Manager.isEnabled(this.id) && !!game.modules.get(BT_ID)?.active;
		} catch {
			return false;
		}
	}

	static _btSetting(key) {
		try {
			return game.settings.get(BT_ID, key);
		} catch {
			return undefined;
		}
	}

	static _bestiary() {
		return game.journal?.get(this._btSetting("bestiary-tracking")) ?? null;
	}

	static _activeGM() {
		return game.users.activeGM ?? game.users.find((u) => u.isGM && u.active) ?? null;
	}

	static _refreshBestiary() {
		game.socket.emit(`module.${BT_ID}`, { action: "UpdateBestiary", data: {} });
		Hooks.callAll("UpdateBestiary", {});
	}

	/* -------------------------------------------- */
	/*  1. Same-name variants                       */
	/* -------------------------------------------- */

	/**
	 * `actorBelongs` is an instance field of Bestiary Tracking's data models, so the
	 * models are subclassed (registered before world documents are built) and each
	 * instance gets a wrapped copy.
	 */
	static _patchDataModels() {
		const models = CONFIG.JournalEntryPage?.dataModels;
		if (!models) return;
		const tool = this;
		for (const type of CREATURE_TYPES) {
			const Base = models[type];
			if (!Base || Base._vibeBestiaryFixes) continue;
			const Patched = class extends Base {
				constructor(...args) {
					super(...args);
					const original = this.actorBelongs;
					if (typeof original === "function") this.actorBelongs = (actor) => tool._belongs(this, actor, original);
				}
			};
			Object.defineProperty(Patched, "name", { value: Base.name });
			Patched._vibeBestiaryFixes = true;
			models[type] = Patched;
		}
		console.log(`${Manager.id} | bestiary-fixes: same-name variant matching installed`);
	}

	/** Bestiary Tracking's match, but a name-only match also needs the same stats. */
	static _belongs(system, actor, original) {
		if (!original(actor)) return false;
		try {
			if (system.uuid === actor.uuid || system.actorState?.actorDuplicates?.includes?.(actor.uuid)) return true;
			const other = this._resolveActor(actor);
			const own = system.uuid ? this._resolveActor({ uuid: system.uuid }) : null;
			// Can't compare (deleted / compendium actor, chat speaker stub): Bestiary Tracking's own answer.
			if (!other || !own || other === own) return true;
			return this._fingerprint(own) === this._fingerprint(other);
		} catch (error) {
			console.warn(`${Manager.id} | bestiary-fixes: stat comparison failed`, error);
			return true;
		}
	}

	static _resolveActor(actor) {
		if (actor?.documentName === "Actor") return actor;
		if (typeof actor?.uuid !== "string") return null;
		try {
			const doc = fromUuidSync(actor.uuid, { strict: false });
			return doc?.documentName === "Actor" ? doc : null;
		} catch {
			return null;
		}
	}

	static _fingerprint(actor) {
		const cached = this._fingerprints.get(actor.uuid);
		if (cached) return cached;
		const fp = actorFingerprint(actor._source ?? actor.toObject?.() ?? {});
		this._fingerprints.set(actor.uuid, fp);
		return fp;
	}

	/** Any page of the active bestiary that Bestiary Tracking matches to this actor (hidden ones too). */
	static findAnyPage(baseActor) {
		const bestiary = this._bestiary();
		if (!bestiary || !baseActor) return null;
		return bestiary.pages.find((p) => {
			try {
				return typeof p.system?.actorBelongs === "function" && p.system.actorBelongs(baseActor);
			} catch {
				return false;
			}
		}) ?? null;
	}

	/* -------------------------------------------- */
	/*  2. Reveal sync between same-name entries    */
	/* -------------------------------------------- */

	static _isCreaturePage(page) {
		return !!page && CREATURE_TYPES.has(page.type);
	}

	static _siblings(page) {
		const name = page.system?.name?.value;
		if (!name || !page.parent) return [];
		return page.parent.pages.filter((p) => p.id !== page.id && this._isCreaturePage(p) && p.system?.name?.value === name);
	}

	/** New entry with same-name entries already there: copy everything they reveal. */
	static _onCreatePage(page) {
		if (!game.user.isActiveGM || !this._isCreaturePage(page)) return;
		if (page.parent?.id !== this._bestiary()?.id) return;
		const siblings = this._siblings(page);
		if (!siblings.length) return;
		const update = buildSyncUpdate(siblings.map((p) => p._source.system), page._source.system);
		const count = Object.keys(update).length;
		if (!count) return;
		page.update(update, { [SYNC_OPTION]: true })
			.then(() => {
				console.log(`${Manager.id} | bestiary-fixes: new entry "${page.name}" got ${count} reveal(s) from ${siblings.length} same-name entr${siblings.length === 1 ? "y" : "ies"}`);
				this._refreshBestiary();
			})
			.catch((error) => console.error(`${Manager.id} | bestiary-fixes: reveal sync failed`, error));
	}

	/** Something revealed on an entry: reveal the same on every same-name entry. */
	static _onUpdatePage(page, changes, options) {
		if (!game.user.isActiveGM || options?.[SYNC_OPTION] || !this._isCreaturePage(page)) return;
		if (page.parent?.id !== this._bestiary()?.id || !hasRevealTrue(changes)) return;
		const siblings = this._siblings(page);
		if (!siblings.length) return;
		const writes = [];
		for (const sibling of siblings) {
			const update = buildSyncUpdate([page._source.system], sibling._source.system);
			if (Object.keys(update).length) writes.push(sibling.update(update, { [SYNC_OPTION]: true }));
		}
		if (!writes.length) return;
		Promise.allSettled(writes).then((results) => {
			results.filter((r) => r.status === "rejected").forEach((r) =>
				console.error(`${Manager.id} | bestiary-fixes: reveal sync failed`, r.reason));
			this._refreshBestiary();
		});
	}

	/* -------------------------------------------- */
	/*  3. Silent auto-add                          */
	/* -------------------------------------------- */

	/** Creatures Bestiary Tracking would register (its "used sections"), never player characters. */
	static _canAutoAdd(actor, baseActor) {
		if (!actor || !baseActor || !this._bestiary()) return false;
		if (actor.hasPlayerOwner || baseActor.hasPlayerOwner) return false;
		if (actor.flags?.["item-piles"]?.data?.enabled) return false;
		return this._validType(actor.type);
	}

	/** Port of Bestiary Tracking's `isValidEntityType` for creatures and hazards. */
	static _validType(type) {
		const used = this._btSetting("used-sections") ?? {};
		if (type === "npc") return !!(used.creature || used.npc);
		if (type === "hazard") return !!used.hazard;
		return false;
	}

	static _resolveTarget(target) {
		if (target?.documentName === "Actor") return { tokenDoc: null, baseActor: target, actor: target };
		const tokenDoc = target?.document ?? target;
		if (tokenDoc?.documentName !== "Token") return null;
		const baseActor = tokenDoc.baseActor ?? game.actors.get(tokenDoc.actorId) ?? null;
		const actor = tokenDoc.actor ?? baseActor;
		return baseActor && actor ? { tokenDoc, baseActor, actor } : null;
	}

	/**
	 * The creature's entry (hidden ones included), adding it silently when it has none.
	 * Accepts a Token, TokenDocument or Actor. Players ask the active GM; null when the
	 * creature can't be added or no GM is online.
	 */
	static async ensureEntry(target) {
		return (await this.resolveEntry(target)).page;
	}

	/**
	 * The creature's entry, added when missing. With `unhide`, a hidden entry of a token
	 * that isn't hidden on the scene is unhidden too (someone can see / target it, so the
	 * entry must open). Returns `{page, reason, action, error}`: `reason` is null on
	 * success, otherwise why it failed (`action` "add" or "unhide"); `page` may still be
	 * set when only the unhide failed.
	 */
	static async resolveEntry(target, { unhide = false } = {}) {
		if (!this._active()) return { page: null, reason: "disabled" };
		const resolved = this._resolveTarget(target);
		if (!resolved) return { page: null, reason: "noActor" };
		let page = this.findAnyPage(resolved.baseActor);
		if (!page) {
			const added = await this._add(resolved);
			if (!added.page) return { ...added, action: "add" };
			page = added.page;
		}
		if (unhide && page.system?.hidden && !resolved.tokenDoc?.hidden) {
			const result = await this._unhide(page, resolved);
			if (result.reason) return { page, ...result, action: "unhide" };
		}
		return { page, reason: null };
	}

	static async _add(resolved) {
		if (!this._canAutoAdd(resolved.actor, resolved.baseActor)) return { page: null, reason: "notTracked" };
		if (game.user.isGM) {
			try {
				const page = await this._gmAdd(resolved);
				return page ? { page, reason: null } : { page: null, reason: "failed" };
			} catch (error) {
				console.error(`${Manager.id} | bestiary-fixes: auto-add failed`, error);
				return { page: null, reason: "failed", error: error?.message ?? String(error) };
			}
		}
		const gm = this._activeGM();
		if (!gm) return { page: null, reason: "noGm" };
		const reply = await this._request(gm, SOCKET_ADD, {
			tokenUuid: resolved.tokenDoc?.uuid ?? null,
			actorUuid: resolved.tokenDoc ? null : resolved.baseActor.uuid
		});
		if (reply.timeout) return { page: null, reason: "timeout" };
		if (!reply.ok) return { page: null, reason: "failed", error: reply.error ?? null };
		// The new page may reach this client just after the GM's reply.
		const page = await this._waitFor(() => this.findAnyPage(resolved.baseActor));
		return page ? { page, reason: null } : { page: null, reason: "notArrived" };
	}

	/** Unhide the entry: page owners directly (Bestiary Tracking's pages are default OWNER), else via the GM. */
	static async _unhide(page, resolved) {
		const name = resolved.actor?.name ?? page.name;
		if (page.isOwner) {
			try {
				await page.update({ "system.hidden": false });
				this._refreshBestiary();
			} catch (error) {
				console.error(`${Manager.id} | bestiary-fixes: unhide failed`, error);
				return { reason: "failed", error: error?.message ?? String(error) };
			}
		} else {
			const gm = this._activeGM();
			if (!gm) return { reason: "noGm" };
			const reply = await this._request(gm, SOCKET_UNHIDE, {
				pageUuid: page.uuid,
				tokenUuid: resolved.tokenDoc?.uuid ?? null
			});
			if (reply.timeout) return { reason: "timeout" };
			if (!reply.ok) return { reason: "failed", error: reply.error ?? null };
		}
		const shown = await this._waitFor(() => !page.system?.hidden);
		if (!shown) return { reason: "stillHidden" };
		console.log(`${Manager.id} | bestiary-fixes: unhid the Bestiary entry of "${name}"`);
		return { reason: null };
	}

	static async _waitFor(check, tries = 20) {
		for (let i = 0; i < tries; i++) {
			const value = check();
			if (value) return value;
			await new Promise((r) => setTimeout(r, 100));
		}
		return null;
	}

	/**
	 * Warning (and console line) for a failed `resolveEntry`, naming the creature and the
	 * reason. Returns false when there was nothing to report (success, tool off).
	 */
	static reportFailure(result, target) {
		if (!result?.reason || result.reason === "disabled" || result.reason === "noActor") return false;
		const t = (key, data) => game.i18n.format(`${Manager.id}.bestiaryFixes.${key}`, data ?? {});
		const resolved = this._resolveTarget(target);
		const name = resolved?.actor?.name ?? result.page?.name ?? "?";
		let reason = t(`reason.${result.reason}`);
		if (result.error) reason = `${reason} (${result.error})`;
		const message = t(result.action === "unhide" ? "notify.unhideFailed" : "notify.addFailed", { name, reason });
		console.warn(`${Manager.id} | bestiary-fixes: ${message}`);
		ui.notifications.warn(message);
		return true;
	}

	/** GM: one add at a time, so two requests for one creature can't make two entries. */
	static _gmAdd(resolved) {
		const run = () => this._gmAddNow(resolved);
		const result = this._addQueue.then(run, run);
		this._addQueue = result.catch(() => null);
		return result;
	}

	/**
	 * Bestiary Tracking's own "Add Monster" macro (its add function isn't exported). The
	 * macro reads the first target synchronously, so the GM's targets are swapped for
	 * this creature for that one call; its "added" notifications are muted.
	 */
	static async _gmAddNow({ baseActor, actor }) {
		let page = this.findAnyPage(baseActor);
		if (page) return page;
		if (!this._canAutoAdd(actor, baseActor)) return null;
		const macro = game.modules.get(BT_ID)?.macros?.addMonster;
		if (typeof macro !== "function") return null;
		const fake = { actor, baseActor, document: { baseActor } };
		const muted = [
			game.i18n.format("PF2EBestiary.Bestiary.Info.AddedToBestiary", { creatures: actor.name }),
			game.i18n.format("PF2EBestiary.Bestiary.Info.AlreadyExistsInBestiary", { creatures: actor.name }),
			game.i18n.localize("PF2EBestiary.Macros.AddMonster.TargetAlreadyInBestiary")
		];
		await this._silently(muted, () => {
			const user = game.user;
			const hadOwn = Object.prototype.hasOwnProperty.call(user, "targets");
			const realTargets = user.targets;
			Object.defineProperty(user, "targets", { value: new Set([fake]), configurable: true, writable: true });
			try {
				return macro();
			} finally {
				delete user.targets;
				if (hadOwn) Object.defineProperty(user, "targets", { value: realTargets, configurable: true, writable: true });
			}
		});
		page = this.findAnyPage(baseActor);
		if (page) console.log(`${Manager.id} | bestiary-fixes: added "${actor.name}" to the Bestiary`);
		return page;
	}

	/** Runs `fn` with these exact info notifications dropped. */
	static async _silently(messages, fn) {
		const notes = ui.notifications;
		if (notes && !notes._vibeBestiaryMute) {
			const original = notes.info;
			const tool = this;
			notes.info = function (message, ...rest) {
				if (tool._muted.some((set) => set.has(message))) return null;
				return original.call(this, message, ...rest);
			};
			notes._vibeBestiaryMute = true;
		}
		const set = new Set(messages);
		this._muted.push(set);
		try {
			return await fn();
		} finally {
			const index = this._muted.indexOf(set);
			if (index >= 0) this._muted.splice(index, 1);
		}
	}

	/** Ask the GM; resolves `{ok, error}` from the reply, or `{ok: false, timeout: true}`. */
	static _request(gm, action, payload) {
		const requestId = foundry.utils.randomID();
		return new Promise((resolve) => {
			const timer = setTimeout(() => {
				this._pending.delete(requestId);
				resolve({ ok: false, timeout: true });
			}, REQUEST_TIMEOUT_MS);
			this._pending.set(requestId, (reply) => {
				clearTimeout(timer);
				this._pending.delete(requestId);
				resolve(reply);
			});
			game.socket.emit(SOCKET_EVENT, { action, requestId, userId: game.user.id, ...payload }, { recipients: [gm.id] });
		});
	}

	static _onSocketMessage(data, userId) {
		if (data?.action === SOCKET_ADD_RESULT || data?.action === SOCKET_UNHIDE_RESULT) {
			if (data.userId !== game.user.id || !game.users.get(userId)?.isGM) return;
			this._pending.get(data.requestId)?.({ ok: !!data.ok, error: data.error ?? null });
			return;
		}
		const work = data?.action === SOCKET_ADD ? () => this._gmHandleAdd(data)
			: data?.action === SOCKET_UNHIDE ? () => this._gmHandleUnhide(data)
			: null;
		if (!work) return;
		if (!game.user.isGM || this._activeGM()?.id !== game.user.id || data.userId !== userId) return;
		const resultAction = data.action === SOCKET_ADD ? SOCKET_ADD_RESULT : SOCKET_UNHIDE_RESULT;
		Promise.resolve()
			.then(work)
			.then((ok) => ({ ok: !!ok, error: ok ? null : undefined }))
			.catch((error) => {
				console.error(`${Manager.id} | bestiary-fixes: ${data.action} failed`, error);
				return { ok: false, error: error?.message ?? String(error) };
			})
			.then(({ ok, error }) => {
				game.socket.emit(SOCKET_EVENT, { action: resultAction, requestId: data.requestId, userId, ok, error: error ?? null }, { recipients: [userId] });
			});
	}

	static async _gmHandleAdd(data) {
		const doc = await fromUuid(data.tokenUuid ?? data.actorUuid ?? "");
		const resolved = this._resolveTarget(doc);
		if (!resolved) throw new Error("creature not found on the GM's side");
		const page = this.findAnyPage(resolved.baseActor) ?? (await this._gmAdd(resolved));
		if (!page) throw new Error("Bestiary Tracking didn't create the entry");
		return true;
	}

	/** GM: unhide only an entry of the active bestiary that belongs to a token that isn't hidden. */
	static async _gmHandleUnhide(data) {
		const page = await fromUuid(data.pageUuid ?? "");
		if (!page || page.parent?.id !== this._bestiary()?.id || !String(page.type).startsWith(`${BT_ID}.`)) {
			throw new Error("entry not found in the active Bestiary");
		}
		const tokenDoc = data.tokenUuid ? await fromUuid(data.tokenUuid) : null;
		const resolved = this._resolveTarget(tokenDoc);
		if (!resolved?.tokenDoc) throw new Error("token not found on the GM's side");
		if (resolved.tokenDoc.hidden) throw new Error("the token is hidden");
		if (!page.system?.actorBelongs?.(resolved.baseActor)) throw new Error("entry doesn't belong to that token");
		if (page.system.hidden) {
			await page.update({ "system.hidden": false });
			this._refreshBestiary();
			console.log(`${Manager.id} | bestiary-fixes: unhid the Bestiary entry of "${resolved.actor.name}" for ${game.users.get(data.userId)?.name}`);
		}
		return true;
	}

	/** Bestiary Tracking registers combatants only at combat start: add ones that join later. */
	static _onCreateCombatant(combatant) {
		if (!game.user.isActiveGM || !combatant?.parent?.started) return;
		if (this._btSetting("automatic-combat-registration") !== 1) return;
		const tokenDoc = combatant.token;
		if (!tokenDoc) return;
		this.ensureEntry(tokenDoc).catch((error) =>
			console.error(`${Manager.id} | bestiary-fixes: combatant auto-add failed`, error));
	}

	/* -------------------------------------------- */
	/*  4. Double-click open                        */
	/* -------------------------------------------- */

	static _patchTokenClicks() {
		if (typeof libWrapper !== "function") return; // Bestiary Tracking's double-click needs libWrapper
		const proto = CONFIG.Token?.objectClass?.prototype;
		if (!proto || proto._vibeBestiaryFixesPatched) return;
		proto._vibeBestiaryFixesPatched = true;
		const tool = this;
		const canView = proto._canView;
		const onClickLeft2 = proto._onClickLeft2;
		// A token's own permission override can hide it from a player even though the
		// creature is meant to open in the Bestiary: let the double-click through.
		proto._canView = function (user, event) {
			if (canView.call(this, user, event)) return true;
			try {
				return !user?.isGM && tool._opensBestiary(this, !!event?.altKey);
			} catch {
				return false;
			}
		};
		proto._onClickLeft2 = function (event) {
			try {
				if (tool._shouldAddOnOpen(this, event)) {
					tool._addAndOpen(this, !!event?.altKey);
					return;
				}
			} catch (error) {
				console.error(`${Manager.id} | bestiary-fixes: double-click check failed`, error);
			}
			return onClickLeft2.call(this, event);
		};
		console.log(`${Manager.id} | bestiary-fixes: token double-click patched`);
	}

	/** Same checks Bestiary Tracking's double-click runs before it looks for the entry. */
	static _opensBestiary(token, altKey) {
		if (!this._btSetting("doubleClickOpen")) return false;
		const doc = token.document;
		const baseActor = doc?.baseActor ?? game.actors.get(doc?.actorId);
		const actor = token.actor;
		if (!baseActor || !actor) return false;
		if (!this._validType(baseActor.type)) return false;
		if (game.user.isGM) {
			if (!altKey) return false;
		} else if (baseActor.ownership?.default > 1 || (baseActor.ownership?.[game.user.id] ?? 0) > 1) {
			return false;
		}
		if (actor.isDead && !altKey) return false;
		if (actor.flags?.["item-piles"]?.data?.enabled && !altKey) return false;
		return true;
	}

	/** Double-click on a creature with no entry, or with a hidden one (the token is visible, so it must open). */
	static _shouldAddOnOpen(token, event) {
		if (!this._opensBestiary(token, !!event?.altKey)) return false;
		const resolved = this._resolveTarget(token);
		if (!resolved) return false;
		const page = this.findAnyPage(resolved.baseActor);
		if (page) return !!page.system?.hidden && !resolved.tokenDoc?.hidden;
		return true;
	}

	/** Add / unhide in the background, then double-click again so Bestiary Tracking opens the entry. */
	static _addAndOpen(token, altKey) {
		this.resolveEntry(token, { unhide: true })
			.then((result) => {
				if (!result.page || result.reason) {
					if (!this.reportFailure(result, token)) {
						ui.notifications.info(game.i18n.localize("PF2EBestiary.Macros.ShowMonster.TargetNotInBestiary"));
					}
					return;
				}
				if (token.destroyed || !token.document?.parent) return;
				token._onClickLeft2({
					currentTarget: token,
					altKey,
					shiftKey: false,
					ctrlKey: false,
					metaKey: false,
					stopPropagation() {},
					preventDefault() {}
				});
			})
			.catch((error) => {
				console.error(`${Manager.id} | bestiary-fixes: double-click open failed`, error);
				this.reportFailure({ reason: "failed", error: error?.message ?? String(error) }, token);
			});
	}
}
