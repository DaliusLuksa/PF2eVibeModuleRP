import { Manager } from "../core/manager.js";

const MODULE_ROOT = "modules/pf2e-vibemodulerp";
const WINDOW_ID = "vibe-loot-distributor";
const WINDOW_TEMPLATE = `${MODULE_ROOT}/templates/loot-distributor.hbs`;
const CHAT_TEMPLATE = `${MODULE_ROOT}/templates/loot-distributor-chat.hbs`;
const SOCKET_EVENT = `module.${Manager.id}`;
const SOCKET_PAY_REQUEST = "lootDistributorPayRequest";
const SOCKET_PAY_RESULT = "lootDistributorPayResult";
const GM_RESPONSE_TIMEOUT_MS = 20_000;

/** Copper per denomination (the UI only offers gp/sp/cp; pp is only broken into change). */
const CP = { pp: 1000, gp: 100, sp: 10, cp: 1 };
const DENOMS = ["pp", "gp", "sp", "cp"];

/** Sell Loot % of item value: default (pf2e sell rule) and allowed range. */
const PCT_DEFAULT = 50;
const PCT_MIN = 0;
const PCT_MAX = 200;

/**
 * [Vibed] Loot Distributor.
 *
 * Sell Loot: pick items (and amounts) from the selected character's
 * inventory, type the gp/sp/cp each row sells for (prefilled with half the
 * item's value), then Sell removes the items, pays the coins and posts one
 * chat card. With "split" on, the total is split evenly (to the copper)
 * between the active pf2e Party's characters; each share is paid in the
 * fewest coins (gp → sp → cp) and the leftover copper goes to the seller.
 * Coins for characters the user doesn't own are paid by the GM over the
 * module socket. Distribute Coins mode is a placeholder for now.
 */
export class LootDistributorTool {
	static id = "loot-distributor";
	static category = "loot-distributor";
	static enabledDefault = true;

	static settings = [
		{
			key: "split",
			scope: "user",
			config: false,
			type: Boolean,
			default: true
		}
	];

	static _pending = new Map();

	static init() {
		this._ensureStylesheet();
		try {
			const mod = game.modules.get(Manager.id);
			if (!mod.api) mod.api = {};
			mod.api.lootDistributor = (actor) => this.execute(actor);
		} catch {}
	}

	static ready() {
		game.socket.on(SOCKET_EVENT, this._onSocketMessage.bind(this));
	}

	static _t(key, data) {
		return Manager.localize(`lootDistributor.${key}`, data);
	}

	/** Same runtime fallback as Party Hub: a new manifest stylesheet needs a full restart. */
	static _ensureStylesheet() {
		try {
			const present = [...document.querySelectorAll('link[rel="stylesheet"]')].some((l) =>
				l.getAttribute("href")?.includes("loot-distributor.css")
			);
			if (present) return;
			const link = document.createElement("link");
			link.rel = "stylesheet";
			link.type = "text/css";
			link.href = `${MODULE_ROOT}/styles/loot-distributor.css`;
			document.head.appendChild(link);
			console.log(`${Manager.id} | loot-distributor stylesheet injected at runtime (manifest link missing — restart Foundry to load it normally)`);
		} catch (error) {
			console.warn(`${Manager.id} | loot-distributor stylesheet injection failed`, error);
		}
	}

	static execute(actor) {
		if (!Manager.isEnabled(this.id)) {
			ui.notifications.warn(this._t("notify.disabled"));
			return null;
		}
		actor ??= canvas.tokens?.controlled?.[0]?.actor ?? game.user.character;
		if (!actor?.isOfType?.("character")) {
			ui.notifications.error(this._t("notify.noCharacter"));
			return null;
		}
		if (!actor.isOwner) {
			ui.notifications.error(this._t("notify.notOwner", { name: actor.name }));
			return null;
		}
		foundry.applications.instances.get(WINDOW_ID)?.close();
		return new LootDistributorWindow({ actor }).render({ force: true });
	}

	/* -------------------------------------------- */
	/*  Coin helpers                                */
	/* -------------------------------------------- */

	static _copper({ pp = 0, gp = 0, sp = 0, cp = 0 } = {}) {
		return pp * CP.pp + gp * CP.gp + sp * CP.sp + cp * CP.cp;
	}

	/** Copper → fewest coins, gold first (no platinum — the UI works in gp/sp/cp). */
	static _toCoins(copper) {
		copper = Math.max(Math.floor(copper) || 0, 0);
		const gp = Math.floor(copper / CP.gp);
		const sp = Math.floor((copper % CP.gp) / CP.sp);
		const cp = copper % CP.sp;
		return { gp, sp, cp };
	}

	/** Label for a copper value (fewest coins), or for exact `coins` when given. */
	static _coinsLabel(copper, coins = null) {
		coins ??= this._toCoins(copper);
		const parts = [];
		for (const denom of ["pp", "gp", "sp", "cp"]) {
			if (coins[denom]) parts.push(`${coins[denom]} ${game.i18n.localize(`PF2E.CurrencyAbbreviations.${denom}`)}`);
		}
		return parts.length ? parts.join(", ") : `0 ${game.i18n.localize("PF2E.CurrencyAbbreviations.gp")}`;
	}

	/**
	 * Value of ONE item in copper (may be fractional for priced-per-batch items
	 * like arrows "per 10"). 0 when the item has no price.
	 */
	static _unitCopper(item) {
		try {
			const price = item.price;
			const per = Math.max(1, Number(price?.per) || 1);
			return new game.pf2e.Coins(price?.value ?? {}).copperValue / per;
		} catch {
			return 0;
		}
	}

	/** Sell price for ONE item at `pct` % of its value (default 50 = pf2e sell rule). */
	static _priceAtPct(item, pct) {
		return this._toCoins(Math.floor((this._unitCopper(item) * pct) / 100));
	}

	/** % of the item's value that `copper` (per item) represents, clamped 0–200; null when unpriced. */
	static _pctOf(item, copper) {
		const unit = this._unitCopper(item);
		if (unit <= 0) return null;
		return Math.clamp(Math.round((copper / unit) * 100), PCT_MIN, PCT_MAX);
	}

	/* -------------------------------------------- */
	/*  Inventory helpers                           */
	/* -------------------------------------------- */

	/** Sellable inventory: no coins, no containers that still hold items. */
	static sellableItems(actor) {
		return (actor.inventory?.contents ?? [])
			.filter((item) => {
				if (item.isOfType?.("treasure") && item.isCoinage) return false;
				if (item.isOfType?.("backpack") && (item.contents?.size ?? 0) > 0) return false;
				return (item.quantity ?? 0) > 0;
			})
			.sort((a, b) => a.name.localeCompare(b.name, game.i18n.lang));
	}

	/* -------------------------------------------- */
	/*  Recipients                                  */
	/* -------------------------------------------- */

	/**
	 * Characters sharing the gold: the active pf2e Party's characters, else
	 * every character owned by a non-GM player. The seller is always included.
	 */
	static allRecipients(seller) {
		const party = game.actors.party;
		let list = party?.members?.filter((a) => a.isOfType("character")) ?? [];
		if (!list.length) list = game.actors.filter((a) => a.isOfType("character") && a.hasPlayerOwner);
		const result = list.map((a) => (a.id === seller.id ? seller : a));
		if (!result.includes(seller)) result.unshift(seller);
		return result;
	}

	/** `allRecipients` minus the unchecked ones (the seller can't be unchecked). */
	static recipients(seller, excluded = new Set()) {
		return this.allRecipients(seller).filter((a) => a === seller || !excluded.has(a.id));
	}

	/* -------------------------------------------- */
	/*  Payouts                                     */
	/* -------------------------------------------- */

	static _gmNeeded(payouts) {
		const needsGm = payouts.some((p) => this._copper(p.coins) > 0 && !p.actor.isOwner);
		if (needsGm && !game.users.some((u) => u.isGM && u.active)) {
			ui.notifications.warn(this._t("notify.noGm"));
			return true;
		}
		return false;
	}

	/** Adds each payout's exact coins (owned directly, others via the GM); sets `p.paid`. */
	static async _payOut(payouts) {
		const due = payouts.filter((p) => this._copper(p.coins) > 0);
		const owned = due.filter((p) => p.actor.isOwner);
		const routed = due.filter((p) => !p.actor.isOwner);
		for (const p of owned) {
			try {
				await p.actor.inventory.addCurrency(p.coins);
				p.paid = true;
			} catch (error) {
				console.error(`${Manager.id} | loot-distributor addCurrency failed for ${p.actor.name}`, error);
				p.paid = false;
			}
		}
		if (routed.length) {
			const result = await this._requestGm(routed.map((p) => ({ actorUuid: p.actor.uuid, coins: p.coins })));
			const paidUuids = new Set(result?.paid ?? []);
			for (const p of routed) p.paid = paidUuids.has(p.actor.uuid);
		}
		const failed = due.filter((p) => !p.paid);
		if (failed.length) {
			ui.notifications.error(this._t("notify.payFailed", { names: failed.map((p) => p.actor.name).join(", ") }));
		}
		return failed;
	}

	static _payoutLines(payouts) {
		return payouts.map((p) => ({
			name: p.actor.name,
			coins: this._coinsLabel(this._copper(p.coins), p.coins),
			kept: !!p.kept,
			failed: this._copper(p.coins) > 0 && !p.kept && !p.paid
		}));
	}

	/* -------------------------------------------- */
	/*  Sell flow                                   */
	/* -------------------------------------------- */

	/**
	 * @param {Actor} seller
	 * @param {{itemId: string, quantity: number, copper: number}[]} rows
	 * @param {boolean} split
	 * @param {Set<string>} excluded actor ids left out of the split
	 * @returns {Promise<boolean>} true when the sale went through
	 */
	static async sell(seller, rows, split, excluded = new Set()) {
		await game.settings.set(Manager.id, `${this.id}.split`, !!split);

		// 1. Validate against the CURRENT inventory (merged per item).
		const perItem = new Map();
		for (const row of rows) {
			if (!row.itemId || row.quantity <= 0) continue;
			perItem.set(row.itemId, (perItem.get(row.itemId) ?? 0) + row.quantity);
		}
		if (!perItem.size) {
			ui.notifications.warn(this._t("notify.noRows"));
			return false;
		}
		for (const [itemId, quantity] of perItem) {
			const item = seller.items.get(itemId);
			if (!item) {
				ui.notifications.warn(this._t("notify.itemGone"));
				return false;
			}
			if (quantity > item.quantity) {
				ui.notifications.warn(this._t("notify.tooMany", { name: item.name, have: item.quantity }));
				return false;
			}
		}

		const lines = rows
			.filter((r) => r.itemId && r.quantity > 0)
			.map((r) => {
				const item = seller.items.get(r.itemId);
				const total = this._coinsLabel(r.copper);
				const price =
					r.quantity > 1 && Number.isFinite(r.unit)
						? this._t("chat.priceEach", { total, each: this._coinsLabel(r.unit) })
						: total;
				return { name: item.name, img: item.img, quantity: r.quantity, copper: r.copper, price };
			});
		const totalCopper = lines.reduce((sum, l) => sum + l.copper, 0);

		// 2. Work out the payouts (each share in the fewest coins, leftover to the seller).
		let payouts;
		let shareCopper = null;
		let remainder = 0;
		let count = 1;
		if (split) {
			const actors = this.recipients(seller, excluded);
			count = actors.length;
			shareCopper = Math.floor(totalCopper / count);
			remainder = totalCopper - shareCopper * count;
			payouts = actors.map((actor) => ({
				actor,
				coins: this._toCoins(shareCopper + (actor === seller ? remainder : 0))
			}));
		} else {
			payouts = [{ actor: seller, coins: this._toCoins(totalCopper) }];
		}

		// A GM must be online before anything changes if someone else gets coins.
		if (this._gmNeeded(payouts)) return false;

		// 3. Remove the sold items.
		const updates = [];
		const deletions = [];
		for (const [itemId, quantity] of perItem) {
			const item = seller.items.get(itemId);
			const left = item.quantity - quantity;
			if (left > 0) updates.push({ _id: itemId, "system.quantity": left });
			else deletions.push(itemId);
		}
		try {
			if (updates.length) await seller.updateEmbeddedDocuments("Item", updates);
			if (deletions.length) await seller.deleteEmbeddedDocuments("Item", deletions);
		} catch (error) {
			console.error(`${Manager.id} | loot-distributor item removal failed`, error);
			ui.notifications.error(this._t("notify.removeFailed"));
			return false;
		}

		// 4. Pay the coins.
		await this._payOut(payouts);

		// 5. Chat card.
		const content = await foundry.applications.handlebars.renderTemplate(CHAT_TEMPLATE, {
			sell: true,
			seller: seller.name,
			lines,
			total: this._coinsLabel(totalCopper),
			split: !!split,
			count,
			share: shareCopper !== null ? this._coinsLabel(shareCopper) : null,
			remainder: remainder > 0 ? this._coinsLabel(remainder) : null,
			payouts: this._payoutLines(payouts)
		});
		await ChatMessage.create({ content, speaker: ChatMessage.getSpeaker({ actor: seller }) });
		return true;
	}

	/* -------------------------------------------- */
	/*  Distribute Coins flow                       */
	/* -------------------------------------------- */

	/**
	 * Pure plan (no document access, unit-testable): take `count` shares out of
	 * `purse`. Per share, highest denomination first: when a denomination runs
	 * short, break the first LARGER coin the purse has (next larger first)
	 * straight into the needed one; when no larger coin exists, the missing
	 * part is paid in the next smaller denomination instead (same value).
	 * @returns {{takes: object[], delta: object} | null} null if the purse can't cover it
	 */
	static planDistribution(purse, share, count) {
		const p = { pp: 0, gp: 0, sp: 0, cp: 0 };
		for (const d of DENOMS) p[d] = Math.max(Math.floor(Number(purse?.[d]) || 0), 0);
		const before = { ...p };
		const takes = [];
		for (let i = 0; i < count; i++) {
			const want = { gp: share.gp ?? 0, sp: share.sp ?? 0, cp: share.cp ?? 0 };
			const got = { gp: 0, sp: 0, cp: 0 };
			for (const d of ["gp", "sp", "cp"]) {
				const need = want[d];
				if (!need) continue;
				if (p[d] < need) this._breakInto(p, d, need - p[d]);
				const take = Math.min(p[d], need);
				p[d] -= take;
				got[d] += take;
				const missing = need - take;
				if (missing > 0) {
					if (d === "cp") return null;
					const next = d === "gp" ? "sp" : "cp";
					want[next] += (missing * CP[d]) / CP[next];
				}
			}
			takes.push(got);
		}
		const delta = {};
		for (const d of DENOMS) delta[d] = p[d] - before[d];
		return { takes, delta };
	}

	static _breakInto(p, d, short) {
		const larger = DENOMS.slice(0, DENOMS.indexOf(d)).reverse(); // next larger first
		for (const big of larger) {
			if (short <= 0) break;
			if (!p[big]) continue;
			const rate = CP[big] / CP[d];
			const n = Math.min(p[big], Math.ceil(short / rate));
			p[big] -= n;
			p[d] += n * rate;
			short -= n * rate;
		}
	}

	/**
	 * @param {Actor} giver
	 * @param {{gp: number, sp: number, cp: number}} amount
	 * @param {Set<string>} excluded actor ids left out
	 * @returns {Promise<boolean>}
	 */
	static async distribute(giver, amount, excluded = new Set()) {
		const totalCopper = this._copper(amount);
		if (totalCopper <= 0) {
			ui.notifications.warn(this._t("notify.noAmount"));
			return false;
		}
		const purse = giver.inventory.currency;
		const purseCopper = this._copper(purse);
		const notEnough = () =>
			ui.notifications.warn(
				this._t("notify.notEnoughCoins", { name: giver.name, have: this._coinsLabel(purseCopper), need: this._coinsLabel(totalCopper) })
			);
		if (purseCopper < totalCopper) {
			notEnough();
			return false;
		}
		const actors = this.recipients(giver, excluded);
		const others = actors.filter((a) => a !== giver);
		if (!others.length) {
			ui.notifications.warn(this._t("notify.noRecipients"));
			return false;
		}
		const shareCopper = Math.floor(totalCopper / actors.length);
		const remainder = totalCopper - shareCopper * actors.length;
		if (shareCopper <= 0) {
			ui.notifications.warn(this._t("notify.tooSmall", { count: actors.length }));
			return false;
		}

		const plan = this.planDistribution(purse, this._toCoins(shareCopper), others.length);
		if (!plan) {
			notEnough();
			return false;
		}
		const payouts = others.map((actor, i) => ({ actor, coins: plan.takes[i] }));
		if (this._gmNeeded(payouts)) return false;

		// Giver's purse: change from broken coins goes in first, then the paid-out coins leave.
		const add = {};
		const remove = {};
		for (const d of DENOMS) {
			if (plan.delta[d] > 0) add[d] = plan.delta[d];
			else if (plan.delta[d] < 0) remove[d] = -plan.delta[d];
		}
		try {
			if (Object.keys(add).length) await giver.inventory.addCurrency(add);
			if (Object.keys(remove).length) {
				const ok = await giver.inventory.removeCurrency(remove, { byValue: false });
				if (ok === false) throw new Error("removeCurrency refused");
			}
		} catch (error) {
			console.error(`${Manager.id} | loot-distributor purse update failed`, error);
			ui.notifications.error(this._t("notify.purseFailed"));
			return false;
		}

		await this._payOut(payouts);

		const kept = { actor: giver, coins: this._toCoins(shareCopper + remainder), kept: true };
		const content = await foundry.applications.handlebars.renderTemplate(CHAT_TEMPLATE, {
			distribute: true,
			seller: giver.name,
			total: this._coinsLabel(totalCopper),
			split: true,
			count: actors.length,
			share: this._coinsLabel(shareCopper),
			remainder: remainder > 0 ? this._coinsLabel(remainder) : null,
			payouts: this._payoutLines([kept, ...payouts])
		});
		await ChatMessage.create({ content, speaker: ChatMessage.getSpeaker({ actor: giver }) });
		return true;
	}

	/* -------------------------------------------- */
	/*  GM routing (coins for unowned characters)   */
	/* -------------------------------------------- */

	static _requestGm(payouts) {
		return new Promise((resolve) => {
			const gm = game.users.find((u) => u.isGM && u.active);
			if (!gm) return resolve({ paid: [] });
			const requestId = foundry.utils.randomID();
			const timer = setTimeout(() => {
				this._pending.delete(requestId);
				resolve({ paid: [] });
			}, GM_RESPONSE_TIMEOUT_MS);
			this._pending.set(requestId, { resolve, timer });
			game.socket.emit(SOCKET_EVENT, { action: SOCKET_PAY_REQUEST, requestId, payouts }, { recipients: [gm.id] });
		});
	}

	static _onSocketMessage(data, userId) {
		try {
			if (data?.action === SOCKET_PAY_REQUEST) {
				if (!game.user.isGM) return;
				this._handleGmRequest(data, userId).catch((error) =>
					console.error(`${Manager.id} | loot-distributor GM request failed`, error)
				);
			} else if (data?.action === SOCKET_PAY_RESULT) {
				const pending = this._pending.get(data.requestId);
				if (!pending) return;
				clearTimeout(pending.timer);
				this._pending.delete(data.requestId);
				pending.resolve(data.result ?? { paid: [] });
			}
		} catch (error) {
			console.error(`${Manager.id} | loot-distributor socket handler failed`, error);
		}
	}

	static async _handleGmRequest(data, userId) {
		const paid = [];
		for (const payout of data.payouts ?? []) {
			try {
				const actor = await fromUuid(payout.actorUuid);
				if (!actor?.isOfType?.("character")) continue;
				const coins = {};
				for (const d of ["gp", "sp", "cp"]) coins[d] = Math.max(Math.floor(Number(payout.coins?.[d]) || 0), 0);
				if (this._copper(coins) <= 0) continue;
				await actor.inventory.addCurrency(coins);
				paid.push(payout.actorUuid);
			} catch (error) {
				console.warn(`${Manager.id} | loot-distributor: GM could not pay ${payout?.actorUuid}`, error);
			}
		}
		game.socket.emit(SOCKET_EVENT, { action: SOCKET_PAY_RESULT, requestId: data.requestId, result: { paid } }, { recipients: [userId] });
	}
}

/* -------------------------------------------- */
/*  Window                                      */
/* -------------------------------------------- */

const { HandlebarsApplicationMixin, ApplicationV2 } = foundry.applications.api;

class LootDistributorWindow extends HandlebarsApplicationMixin(ApplicationV2) {
	constructor(options) {
		super(options);
		this.actor = options.actor;
		this.mode = "sell";
		/**
		 * gp/sp/cp = price for ONE item (the GM rates a single item); the row
		 * total is that price × quantity. pct = % of the item's value (null when
		 * the item has no price).
		 * @type {{key: string, itemId: string, quantity: number, gp: number, sp: number, cp: number, pct: number|null}[]}
		 */
		this.rows = [];
		/** Scroll the row list to the bottom on the next render (after adding a row). */
		this._scrollToBottom = false;
		this._scroll = null;
		this.split = !!Manager.setting(LootDistributorTool.id, "split");
		/** Actor ids unchecked in the recipient list (shared by both modes). */
		this.excluded = new Set();
		/** Distribute Coins amount. */
		this.amount = { gp: 0, sp: 0, cp: 0 };
		this.busy = false;
		this._pendingRender = false;
		this._hookIds = [];
	}

	static DEFAULT_OPTIONS = {
		id: WINDOW_ID,
		classes: ["vibe-loot-distributor"],
		window: {
			icon: "fa-solid fa-sack-dollar",
			title: "pf2e-vibemodulerp.lootDistributor.title",
			resizable: true
		},
		position: { width: 690, height: "auto" },
		actions: {
			mode: LootDistributorWindow.#onMode,
			addRow: LootDistributorWindow.#onAddRow,
			removeRow: LootDistributorWindow.#onRemoveRow,
			sell: LootDistributorWindow.#onSell,
			distribute: LootDistributorWindow.#onDistribute,
			postItem: LootDistributorWindow.#onPostItem,
			cancel: LootDistributorWindow.#onCancel
		}
	};

	static PARTS = {
		body: { template: WINDOW_TEMPLATE, root: true }
	};

	get title() {
		return `${LootDistributorTool._t("title")} — ${this.actor.name}`;
	}

	/* ---------------- state helpers ---------------- */

	_items() {
		return LootDistributorTool.sellableItems(this.actor);
	}

	/** Quantity of `itemId` claimed by every row except `exceptKey`. */
	_claimed(itemId, exceptKey) {
		return this.rows.reduce((sum, r) => (r.itemId === itemId && r.key !== exceptKey ? sum + r.quantity : sum), 0);
	}

	/** Drop rows whose item vanished and clamp quantities to what is still owned. */
	_sanitize() {
		for (const row of this.rows) {
			if (!row.itemId) continue;
			const item = this.actor.items.get(row.itemId);
			if (!item || !this._items().includes(item)) {
				Object.assign(row, { itemId: "", quantity: 0, gp: 0, sp: 0, cp: 0, pct: PCT_DEFAULT });
				continue;
			}
			const max = Math.max(item.quantity - this._claimed(row.itemId, row.key), 0);
			if (row.quantity > max) row.quantity = max;
		}
	}

	/** Point a row at `item` with everything still unclaimed and the default 50% price. */
	_setRowItem(row, item) {
		row.itemId = item?.id ?? "";
		row.quantity = item ? Math.max(item.quantity - this._claimed(row.itemId, row.key), 0) : 0;
		const priced = item && LootDistributorTool._unitCopper(item) > 0;
		row.pct = priced || !item ? PCT_DEFAULT : null;
		Object.assign(row, priced ? LootDistributorTool._priceAtPct(item, PCT_DEFAULT) : { gp: 0, sp: 0, cp: 0 });
	}

	_newRow() {
		return { key: foundry.utils.randomID(), itemId: "", quantity: 0, gp: 0, sp: 0, cp: 0, pct: PCT_DEFAULT };
	}

	/** Price of ONE item of the row, in copper. */
	_unitPrice(row) {
		return LootDistributorTool._copper({ gp: row.gp, sp: row.sp, cp: row.cp });
	}

	/** Row total = price per item × quantity. */
	_rowCopper(row) {
		return row.itemId && row.quantity > 0 ? this._unitPrice(row) * row.quantity : 0;
	}

	/** Total being split: sold rows (Sell Loot) or the typed amount (Distribute Coins). */
	_totalCopper() {
		if (this.mode === "coins") return LootDistributorTool._copper(this.amount);
		return this.rows.reduce((sum, r) => sum + this._rowCopper(r), 0);
	}

	_recipientList() {
		return LootDistributorTool.allRecipients(this.actor).map((a) => {
			const self = a === this.actor;
			return { id: a.id, name: a.name, img: a.img, self, checked: self || !this.excluded.has(a.id) };
		});
	}

	_preview() {
		const count = LootDistributorTool.recipients(this.actor, this.excluded).length;
		const total = this._totalCopper();
		const share = Math.floor(total / count);
		const remainder = total - share * count;
		return {
			count,
			share: LootDistributorTool._coinsLabel(share),
			remainder: remainder > 0 ? LootDistributorTool._coinsLabel(remainder) : null
		};
	}

	/* ---------------- rendering ---------------- */

	async _prepareContext(options) {
		const context = await super._prepareContext(options);
		this._sanitize();
		const items = this._items();
		const rows = this.rows.map((row) => {
			const options = items
				.map((item) => {
					const free = item.quantity - this._claimed(item.id, row.key);
					if (free <= 0 && item.id !== row.itemId) return null;
					const container = item.container ? ` (${item.container.name})` : "";
					return {
						value: item.id,
						label: `${item.name}${container} ×${Math.max(free, 0)}`,
						selected: item.id === row.itemId
					};
				})
				.filter(Boolean);
			const item = row.itemId ? this.actor.items.get(row.itemId) : null;
			const max = item ? Math.max(item.quantity - this._claimed(row.itemId, row.key), 0) : 0;
			return {
				...row,
				options,
				img: item?.img ?? null,
				max,
				hasItem: !!item,
				priced: row.pct !== null,
				pctMin: PCT_MIN,
				pctMax: PCT_MAX,
				rowTotal: LootDistributorTool._coinsLabel(this._rowCopper(row))
			};
		});
		const sellMode = this.mode === "sell";
		const purse = this.actor.inventory?.currency ?? {};
		return Object.assign(context, {
			sellMode,
			coinsMode: !sellMode,
			rows,
			hasRows: rows.some((r) => r.hasItem && r.quantity > 0),
			noItems: !items.length,
			total: LootDistributorTool._coinsLabel(this._totalCopper()),
			split: this.split,
			showRecipients: !sellMode || this.split,
			recipients: this._recipientList(),
			preview: this._preview(),
			amount: this.amount,
			hasAmount: LootDistributorTool._copper(this.amount) > 0,
			purse: LootDistributorTool._coinsLabel(LootDistributorTool._copper(purse), {
				pp: purse.pp ?? 0,
				gp: purse.gp ?? 0,
				sp: purse.sp ?? 0,
				cp: purse.cp ?? 0
			}),
			busy: this.busy
		});
	}

	_onFirstRender(context, options) {
		super._onFirstRender?.(context, options);
		const rerender = (doc) => {
			const actor = doc?.actor ?? doc?.parent ?? doc;
			if (actor?.id === this.actor.id) this._backgroundRender();
		};
		// Only updates that can change the recipient list: the party actor
		// (members) or a listed character's name/portrait.
		const party = (actor, change) => {
			if (actor?.isOfType?.("party")) return this._backgroundRender();
			if (!("name" in (change ?? {})) && !("img" in (change ?? {}))) return;
			if (LootDistributorTool.allRecipients(this.actor).some((a) => a.id === actor?.id)) this._backgroundRender();
		};
		// Enter never submits anything in this window (explicit buttons only).
		this.element.addEventListener("keydown", (event) => {
			if (event.key === "Enter" && event.target.matches("input")) event.preventDefault();
		});
		// Drag an item from this character's inventory onto Sell Loot → new row.
		this.element.addEventListener("dragover", (event) => {
			if (this.mode !== "sell" || this.busy) return;
			event.preventDefault();
			this.element.classList.add("ld-dragover");
		});
		this.element.addEventListener("dragleave", (event) => {
			if (!this.element.contains(event.relatedTarget)) this.element.classList.remove("ld-dragover");
		});
		this.element.addEventListener("drop", (event) => {
			this.element.classList.remove("ld-dragover");
			if (this.mode !== "sell" || this.busy) return;
			event.preventDefault();
			// dataTransfer is only readable during the event, so read it now.
			const data = foundry.applications.ux.TextEditor.implementation.getDragEventData(event);
			this._onDropItem(data).catch((error) => console.error(`${Manager.id} | loot-distributor drop failed`, error));
		});
		// A deferred background render runs once focus leaves the dropdown/input.
		this.element.addEventListener("focusout", () => {
			setTimeout(() => {
				if (this._pendingRender && !this._editing()) this._backgroundRender();
			}, 0);
		});
		this._hookIds = [
			["createItem", Hooks.on("createItem", rerender)],
			["updateItem", Hooks.on("updateItem", rerender)],
			["deleteItem", Hooks.on("deleteItem", rerender)],
			["updateActor", Hooks.on("updateActor", party)]
		];
	}

	/** True while a dropdown or input in this window has focus (works in detached windows too). */
	_editing() {
		const active = this.element?.ownerDocument?.activeElement;
		return !!active && this.element.contains(active) && active.matches("select, input");
	}

	/**
	 * Re-render caused by document hooks, not by the user. Re-rendering while a
	 * dropdown is open replaces it and the open list snaps shut, so it waits
	 * until focus leaves the control.
	 */
	_backgroundRender() {
		if (this.busy || !this.rendered) return;
		if (this._editing()) {
			this._pendingRender = true;
			return;
		}
		this._pendingRender = false;
		this.render();
	}

	_onClose(options) {
		super._onClose?.(options);
		for (const [hook, id] of this._hookIds) Hooks.off(hook, id);
		this._hookIds = [];
	}

	/** Remember scroll positions: every render replaces the row list. */
	_preRender(context, options) {
		const el = this.element;
		if (el) {
			this._scroll = {
				rows: el.querySelector(".ld-rows")?.scrollTop ?? 0,
				content: el.querySelector(".window-content")?.scrollTop ?? 0
			};
		}
		return super._preRender?.(context, options);
	}

	_restoreScroll() {
		const list = this.element.querySelector(".ld-rows");
		const content = this.element.querySelector(".window-content");
		if (this._scrollToBottom) {
			this._scrollToBottom = false;
			if (list) list.scrollTop = list.scrollHeight;
			if (content) content.scrollTop = content.scrollHeight;
			return;
		}
		if (!this._scroll) return;
		if (list) list.scrollTop = this._scroll.rows;
		if (content) content.scrollTop = this._scroll.content;
	}

	/** Dropped item → new row, only for sellable items of this character's own inventory. */
	async _onDropItem(data) {
		if (data?.type !== "Item" || !data.uuid) return;
		const dropped = await fromUuid(data.uuid);
		const owner = dropped?.actor;
		const item = owner && (owner === this.actor || owner.id === this.actor.id) ? this.actor.items.get(dropped.id) : null;
		if (!item) {
			ui.notifications.warn(LootDistributorTool._t("notify.dropNotOwn", { name: this.actor.name }));
			return;
		}
		if (!this._items().includes(item)) {
			ui.notifications.warn(LootDistributorTool._t("notify.dropNotSellable", { name: item.name }));
			return;
		}
		if (item.quantity - this._claimed(item.id, null) <= 0) {
			ui.notifications.warn(LootDistributorTool._t("notify.dropAllListed", { name: item.name }));
			return;
		}
		const row = this._newRow();
		this.rows.push(row);
		this._setRowItem(row, item);
		this._scrollToBottom = true;
		this.render();
	}

	_onRender(context, options) {
		super._onRender?.(context, options);
		this._pendingRender = false;
		const root = this.element;
		this._restoreScroll();

		root.querySelectorAll("select[data-field='itemId']").forEach((select) => {
			select.addEventListener("change", () => {
				const row = this._row(select);
				if (!row) return;
				row.itemId = select.value;
				this._setRowItem(row, this.actor.items.get(row.itemId) ?? null);
				this.render();
			});
		});

		// Quantity only multiplies the per-item price; the price itself stays.
		root.querySelectorAll("input[data-field='quantity']").forEach((input) => {
			input.addEventListener("change", () => {
				const row = this._row(input);
				if (!row) return;
				const item = this.actor.items.get(row.itemId);
				const max = item ? Math.max(item.quantity - this._claimed(row.itemId, row.key), 0) : 0;
				row.quantity = Math.clamp(Math.floor(Number(input.value)) || 0, 0, max);
				this.render();
			});
		});

		// Coins typed → % follows (no re-render, focus kept).
		root.querySelectorAll(".ld-row input[data-field='gp'], .ld-row input[data-field='sp'], .ld-row input[data-field='cp']").forEach((input) => {
			const apply = () => {
				const row = this._row(input);
				if (!row) return;
				row[input.dataset.field] = Math.max(Math.floor(Number(input.value)) || 0, 0);
				const item = this.actor.items.get(row.itemId);
				if (item && row.pct !== null) {
					row.pct = LootDistributorTool._pctOf(item, this._unitPrice(row));
					const pct = input.closest(".ld-row")?.querySelector("input[data-field='pct']");
					if (pct) pct.value = row.pct;
				}
				this._refreshTotals();
			};
			input.addEventListener("input", apply);
			input.addEventListener("change", () => {
				apply();
				input.value = this._row(input)?.[input.dataset.field] ?? 0;
			});
		});

		// % typed → coins follow (per item, fewest coins).
		root.querySelectorAll(".ld-row input[data-field='pct']").forEach((input) => {
			const apply = () => {
				const row = this._row(input);
				const item = row ? this.actor.items.get(row.itemId) : null;
				if (!item || row.pct === null) return;
				row.pct = Math.clamp(Math.floor(Number(input.value)) || 0, PCT_MIN, PCT_MAX);
				Object.assign(row, LootDistributorTool._priceAtPct(item, row.pct));
				const line = input.closest(".ld-row");
				for (const d of ["gp", "sp", "cp"]) {
					const coin = line?.querySelector(`input[data-field='${d}']`);
					if (coin) coin.value = row[d];
				}
				this._refreshTotals();
			};
			input.addEventListener("input", apply);
			input.addEventListener("change", () => {
				apply();
				const row = this._row(input);
				if (row?.pct !== null && row?.pct !== undefined) input.value = row.pct;
			});
		});

		root.querySelectorAll("input[data-amount]").forEach((input) => {
			const apply = () => {
				this.amount[input.dataset.amount] = Math.max(Math.floor(Number(input.value)) || 0, 0);
				this._refreshTotals();
			};
			input.addEventListener("input", apply);
			input.addEventListener("change", () => {
				apply();
				input.value = this.amount[input.dataset.amount];
			});
		});

		root.querySelector("input[name='split']")?.addEventListener("change", (event) => {
			this.split = event.currentTarget.checked;
			this.render();
		});

		root.querySelectorAll("input[data-recipient]").forEach((input) => {
			input.addEventListener("change", () => {
				if (input.checked) this.excluded.delete(input.dataset.recipient);
				else this.excluded.add(input.dataset.recipient);
				this.render();
			});
		});
	}

	_row(el) {
		const key = el.closest("[data-row-key]")?.dataset.rowKey;
		return this.rows.find((r) => r.key === key) ?? null;
	}

	/** Live total/preview update while typing coins (no re-render → focus kept). */
	_refreshTotals() {
		const root = this.element;
		for (const row of this.rows) {
			const el = root.querySelector(`[data-row-key="${row.key}"] .ld-row-total`);
			if (el) el.textContent = LootDistributorTool._coinsLabel(this._rowCopper(row));
		}
		const total = root.querySelector(".ld-total-value");
		if (total) total.textContent = LootDistributorTool._coinsLabel(this._totalCopper());
		const p = this._preview();
		const share = root.querySelector(".ld-share-value");
		if (share) share.textContent = p.share;
		const rem = root.querySelector(".ld-remainder");
		if (rem) {
			rem.hidden = !p.remainder;
			rem.querySelector(".ld-remainder-value").textContent = p.remainder ?? "";
		}
		const distribute = root.querySelector("button[data-action='distribute']");
		if (distribute) distribute.disabled = this.busy || LootDistributorTool._copper(this.amount) <= 0;
	}

	/* ---------------- actions ---------------- */

	static #onMode(_event, target) {
		this.mode = target.dataset.mode === "coins" ? "coins" : "sell";
		this.render();
	}

	static #onAddRow() {
		this.rows.push(this._newRow());
		this._scrollToBottom = true;
		this.render();
	}

	static #onRemoveRow(_event, target) {
		const key = target.closest("[data-row-key]")?.dataset.rowKey;
		this.rows = this.rows.filter((r) => r.key !== key);
		this.render();
	}

	async _run(task, failKey) {
		if (this.busy) return;
		this.busy = true;
		try {
			if (await task()) {
				this.close();
				return;
			}
		} catch (error) {
			console.error(`${Manager.id} | loot-distributor ${failKey} failed`, error);
			ui.notifications.error(LootDistributorTool._t(`notify.${failKey}Failed`));
		} finally {
			this.busy = false;
		}
		if (this.rendered) this.render();
	}

	static async #onSell() {
		const rows = this.rows
			.filter((r) => r.itemId && r.quantity > 0)
			.map((r) => ({ itemId: r.itemId, quantity: r.quantity, unit: this._unitPrice(r), copper: this._rowCopper(r) }));
		if (!rows.length) {
			ui.notifications.warn(LootDistributorTool._t("notify.noRows"));
			return;
		}
		return this._run(() => LootDistributorTool.sell(this.actor, rows, this.split, new Set(this.excluded)), "sell");
	}

	static async #onDistribute() {
		return this._run(() => LootDistributorTool.distribute(this.actor, { ...this.amount }, new Set(this.excluded)), "distribute");
	}

	/** Row icon → post the item to chat (same as the sheet's item image click). */
	static #onPostItem(event, target) {
		const row = this._row(target);
		const item = row?.itemId ? this.actor.items.get(row.itemId) : null;
		return item?.toMessage(event);
	}

	static #onCancel() {
		return this.close();
	}
}
