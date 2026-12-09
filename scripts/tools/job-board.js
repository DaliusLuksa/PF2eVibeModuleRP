import { Manager } from "../core/manager.js";
import { rememberWindowPosition } from "../core/window-positions.js";
import { EarnIncomeTool } from "./earn-income.js";

const MODULE_ROOT = `modules/${Manager.id}`;
const STORIES_PATH = `${MODULE_ROOT}/data/job-board.json`;
const TEMPLATE = `${MODULE_ROOT}/templates/job-board.hbs`;
const SOCKET_EVENT = `module.${Manager.id}`;
const SOCKET_CLAIM = "jobBoardClaim";
const SOCKET_CLAIM_RESULT = "jobBoardClaimResult";
const GM_RESPONSE_TIMEOUT_MS = 15_000;

const REFRESH_MODES = ["manual", "daily", "weekly", "monthly"];
/** Non-skill statistics always in the pool (same extras as [Vibed] Earn Income). */
const EXTRA_STATISTICS = ["perception", "fortitude", "reflex", "will"];
/** Random look per job (stored on the job so it never changes on re-render). */
export const NOTE_STYLES = ["plain", "burnt", "crumpled", "torn", "fancy", "scribbled"];
export const PIN_STYLES = ["red", "blue", "green", "brass", "nail", "tape", "seal"];

export const JOB_BOARD_DEFAULTS = Object.freeze({
	maxJobs: 6,
	minLevel: 0,
	maxLevel: 5,
	minDays: 1,
	maxDays: 4,
	refresh: "manual",
	ignoreLimit: false,
	lockDetails: true,
	ignoreDays: true,
	levelWeights: Object.freeze({ low: 50, mid: 35, high: 15 })
});

/* -------------------------------------------- */
/*  Pure helpers (no Foundry access)            */
/* -------------------------------------------- */

/** Clamp + sanitize a stored config object. */
export function sanitizeConfig(raw) {
	const c = { ...JOB_BOARD_DEFAULTS, ...(raw && typeof raw === "object" ? raw : {}) };
	const int = (v, lo, hi, d) => {
		const n = Math.floor(Number(v));
		return Number.isFinite(n) ? Math.min(Math.max(n, lo), hi) : d;
	};
	const out = {
		maxJobs: int(c.maxJobs, 1, 12, JOB_BOARD_DEFAULTS.maxJobs),
		minLevel: int(c.minLevel, 0, 20, JOB_BOARD_DEFAULTS.minLevel),
		maxLevel: int(c.maxLevel, 0, 20, JOB_BOARD_DEFAULTS.maxLevel),
		minDays: int(c.minDays, 1, 60, JOB_BOARD_DEFAULTS.minDays),
		maxDays: int(c.maxDays, 1, 60, JOB_BOARD_DEFAULTS.maxDays),
		refresh: REFRESH_MODES.includes(c.refresh) ? c.refresh : JOB_BOARD_DEFAULTS.refresh,
		// Older configs: "One character per job" off meant no limit.
		ignoreLimit: raw?.ignoreLimit === undefined ? raw?.singleUse === false : !!c.ignoreLimit,
		lockDetails: c.lockDetails !== false,
		ignoreDays: c.ignoreDays !== false,
		levelWeights: {
			low: int(c.levelWeights?.low, 0, 100, JOB_BOARD_DEFAULTS.levelWeights.low),
			mid: int(c.levelWeights?.mid, 0, 100, JOB_BOARD_DEFAULTS.levelWeights.mid),
			high: int(c.levelWeights?.high, 0, 100, JOB_BOARD_DEFAULTS.levelWeights.high)
		}
	};
	if (out.maxLevel < out.minLevel) out.maxLevel = out.minLevel;
	if (out.maxDays < out.minDays) out.maxDays = out.minDays;
	return out;
}

/** No more characters may take the job (limit reached, unless the limit is ignored). */
export function isJobFull(job, config) {
	return !config.ignoreLimit && (job?.takenBy?.length ?? 0) >= jobLimit(job);
}

/**
 * Days the job really takes: always 1 while "Ignore day requirement for jobs" is on.
 * The rolled `days` stays stored on the job, so switching the setting off restores it.
 */
export function jobDays(job, config) {
	if (config.ignoreDays) return 1;
	const n = Math.floor(Number(job?.days));
	return Number.isFinite(n) && n >= 1 ? n : 1;
}

/** How many characters the job takes (rolled 1..party size at posting; older jobs = 1). */
export function jobLimit(job) {
	const n = Math.floor(Number(job?.limit));
	return Number.isFinite(n) && n >= 1 ? n : 1;
}

/** "Sailing Lore" → "sailing". */
export function loreTopic(label) {
	const topic = String(label ?? "").replace(/\blore\b/i, "").trim().toLowerCase();
	return topic || String(label ?? "").toLowerCase();
}

const PLURAL_VERBS = { needs: "need", wants: "want", "is looking for": "are looking for", seeks: "seek", "is hiring": "are hiring" };

function pick(list, rng) {
	if (!Array.isArray(list) || !list.length) return undefined;
	return list[Math.floor(rng() * list.length) % list.length];
}

function capitalize(text) {
	return text ? text.charAt(0).toUpperCase() + text.slice(1) : text;
}

function randInt(lo, hi, rng) {
	return lo + Math.floor(rng() * (hi - lo + 1));
}

/**
 * Tier (0 low, 1 mid, 2 high) of every level in the GM's min–max range:
 * the range is split into thirds (1 level → low only, 2 levels → low + mid).
 */
export function levelTiers(minLevel, maxLevel) {
	const n = maxLevel - minLevel + 1;
	const tiers = new Map();
	for (let i = 0; i < n; i++) tiers.set(minLevel + i, Math.min(2, Math.floor((i * 3) / n)));
	return tiers;
}

/**
 * Weighted job level within [lo, hi] (hi may be capped below the GM max by the party).
 * Each tier's weight is shared by its levels; unreachable levels drop out and the rest
 * renormalize. All weights 0 → every reachable level equally likely.
 */
export function pickLevel(lo, hi, config, rng = Math.random) {
	const tiers = levelTiers(config.minLevel, config.maxLevel);
	const w = config.levelWeights ?? JOB_BOARD_DEFAULTS.levelWeights;
	const tierWeight = [w.low, w.mid, w.high].map((v) => Math.max(0, Number(v) || 0));
	const perTier = [0, 0, 0];
	for (const t of tiers.values()) perTier[t]++;
	const candidates = [];
	for (let level = lo; level <= hi; level++) {
		const t = tiers.get(level) ?? 0;
		candidates.push({ level, weight: perTier[t] ? tierWeight[t] / perTier[t] : 0 });
	}
	if (!candidates.length) return lo;
	const total = candidates.reduce((sum, c) => sum + c.weight, 0);
	if (total <= 0) return candidates[Math.floor(rng() * candidates.length) % candidates.length].level;
	let roll = rng() * total;
	for (const c of candidates) {
		roll -= c.weight;
		if (roll < 0) return c.level;
	}
	return candidates[candidates.length - 1].level;
}

/** Story templates for one pool entry (specific key first, then the generic Lore list). */
export function templatesFor(entry, stories) {
	const t = stories?.templates ?? {};
	if (Array.isArray(t[entry.slug]) && t[entry.slug].length) return t[entry.slug];
	if (entry.lore && Array.isArray(t.lore) && t.lore.length) return t.lore;
	return [{ title: `${entry.label} work`, want: `someone skilled in ${entry.label.toLowerCase()}` }];
}

/** "<who> <from> <verb> <want> because <reason>." with the Lore topic filled in. */
export function composeStory(entry, stories, rng = Math.random) {
	const tpl = pick(templatesFor(entry, stories), rng);
	const whoRaw = pick(tpl.who ?? stories?.who, rng) ?? "A local";
	const who = typeof whoRaw === "string" ? { name: whoRaw, plural: false } : { name: String(whoRaw.name ?? "A local"), plural: !!whoRaw.plural };
	const from = pick(tpl.from ?? stories?.from, rng) ?? "";
	let verb = pick(tpl.verbs ?? stories?.verbs, rng) ?? "needs";
	if (who.plural) verb = PLURAL_VERBS[verb] ?? verb;
	const reason = pick(tpl.reasons?.length ? tpl.reasons : stories?.reasons, rng);
	const fill = (s) => String(s ?? "").replaceAll("{lore}", loreTopic(entry.label)).replaceAll("{skill}", entry.label.toLowerCase());
	const parts = [who.name, from, verb, fill(tpl.want)].filter(Boolean);
	let text = parts.join(" ").replace(/\s+/g, " ");
	if (reason) text += ` because ${fill(reason)}`;
	text = capitalize(text.trim()) + ".";
	const detail = pick(tpl.details ?? stories?.details, rng) ?? "";
	return { title: fill(tpl.title) || entry.label, text, detail: fill(detail) };
}

/**
 * Build a fresh set of jobs.
 * @param {Array<{slug,label,lore,bestLevel}>} pool  Statistics at least one party member is trained in
 * @param {object} stories  data/job-board.json
 * @param {object} config   sanitized config
 * @param {object} [deps]   { rng, makeId }
 */
export function generateJobs(pool, stories, config, { rng = Math.random, makeId, partySize = 1 } = {}) {
	const maxLimit = Math.max(1, Math.floor(Number(partySize)) || 1);
	makeId ??= () => Math.random().toString(36).slice(2, 18);
	// A job above everyone's level could never be taken: cap at the best trained member.
	const usable = pool
		.map((entry) => ({ entry, hi: Math.min(config.maxLevel, entry.bestLevel ?? config.maxLevel) }))
		.filter(({ hi }) => hi >= config.minLevel);
	if (!usable.length) return [];
	const shuffled = [...usable];
	for (let i = shuffled.length - 1; i > 0; i--) {
		const j = Math.floor(rng() * (i + 1));
		[shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
	}
	const jobs = [];
	for (let i = 0; i < config.maxJobs; i++) {
		// Every statistic once before any repeats.
		const { entry, hi } = shuffled[i % shuffled.length];
		const story = composeStory(entry, stories, rng);
		jobs.push({
			id: makeId(),
			skill: entry.slug,
			skillLabel: entry.label,
			lore: !!entry.lore,
			level: pickLevel(config.minLevel, hi, config, rng),
			days: randInt(config.minDays, config.maxDays, rng),
			title: story.title,
			text: story.text,
			detail: story.detail,
			tilt: Math.round((rng() * 5 - 2.5) * 10) / 10,
			style: pick(NOTE_STYLES, rng),
			pin: pick(PIN_STYLES, rng),
			limit: randInt(1, maxLimit, rng),
			takenBy: []
		});
	}
	return jobs;
}

/** Numeric period index for a refresh mode from world-time numbers (higher = later). */
export function periodKey(mode, { worldTime, secondsPerDay, dayOfWeek, daysInWeek, year, month }) {
	const dayIndex = Math.floor(worldTime / (secondsPerDay || 86400));
	switch (mode) {
		case "daily":
			return dayIndex;
		case "weekly":
			return Math.floor((dayIndex - (dayOfWeek ?? 0)) / (daysInWeek || 7));
		case "monthly":
			return (year ?? 0) * 100 + (month ?? 0);
		default:
			return null;
	}
}

/* -------------------------------------------- */
/*  Tool                                        */
/* -------------------------------------------- */

/**
 * Job Board — a tavern board of Earn Income jobs.
 *
 * Jobs are generated from data/job-board.json story pools for the statistics
 * the party is trained in (skills, Lores, optionally Perception and saves).
 * Taking a job runs [Vibed] Earn Income: instantly with the job's values
 * ("Lock job details" on) or via its dialog pre-filled (off). The GM tunes the
 * board from the in-window settings view and may refresh it daily, weekly or
 * monthly with world time (Calendaria drives world time).
 * State lives in a world setting; only GMs write it (claims are GM-routed).
 */
export class JobBoardTool {
	static id = "job-board";
	static category = "job-board";
	static enabledDefault = true;

	static settings = [
		{
			key: "state",
			scope: "world",
			config: false,
			type: Object,
			default: { jobs: [], periodKey: null, generatedAt: null },
			onChange: () => JobBoardTool._render()
		},
		{
			key: "config",
			scope: "world",
			config: false,
			type: Object,
			default: { ...JOB_BOARD_DEFAULTS },
			onChange: () => JobBoardTool._render()
		}
	];

	static _window = null;
	/** "board" | "settings"; `_detailId` = open contract (board view only). */
	static _view = "board";
	static _detailId = null;
	static _stories = null;
	static _pending = new Map();
	static _writeQueue = Promise.resolve();

	/* -------------------------------------------- */
	/*  Lifecycle                                   */
	/* -------------------------------------------- */

	static init() {
		this._ensureStylesheet();
		try {
			const mod = game.modules.get(Manager.id);
			if (!mod.api) mod.api = {};
			mod.api.jobBoard = () => this._openWindow();
		} catch {}
		// No keybind (user rule): opened from the Feature Hub and Job Board tokens only.
		// Token click patch must land before the first canvas draw: placeables copy
		// their permission/callback functions into the MouseInteractionManager when
		// drawn. `setup` runs after every init (the system's Token class is set) and
		// before the canvas.
		Hooks.once("setup", () => {
			if (Manager.isEnabled(this.id)) this._patchTokenClicks();
		});
	}

	/* -------------------------------------------- */
	/*  Job Board tokens on the scene               */
	/* -------------------------------------------- */

	static _isBoardToken(token) {
		try {
			return !!token?.actor?.getFlag(Manager.id, "jobBoard");
		} catch {
			return false;
		}
	}

	/**
	 * Clicking a Job Board token opens the board.
	 * - Players: one click. A click on a token you don't own normally falls through to
	 *   the map and deselects your own token (the board needs it to know who takes a
	 *   job), so the click is accepted here, handled, and stopped — selection stays.
	 * - GM: one click selects/moves it as usual; double-click opens the board (not the sheet).
	 * Only pointer clicks on board tokens are affected: box-select, Tab cycling and the
	 * target tool keep the original behavior, and hidden tokens aren't clickable for players.
	 */
	static _patchTokenClicks() {
		const proto = CONFIG.Token?.objectClass?.prototype;
		if (!proto || proto._vibeJobBoardPatched) return;
		proto._vibeJobBoardPatched = true;
		const tool = this;
		const canControl = proto._canControl;
		const onClickLeft = proto._onClickLeft;
		const canView = proto._canView;
		const onClickLeft2 = proto._onClickLeft2;
		const playerClick = (token, user, event) =>
			tool._isBoardToken(token) && !user?.isGM && event?.type === "pointerdown" && game.activeTool !== "target";

		proto._canControl = function (user, event) {
			if (playerClick(this, user, event)) return !!this.layer?.active && !this.layer._draggedToken;
			return canControl.call(this, user, event);
		};
		proto._onClickLeft = function (event) {
			if (playerClick(this, game.user, event)) {
				event.stopPropagation();
				tool._openWindow();
				return;
			}
			return onClickLeft.call(this, event);
		};
		proto._canView = function (user, event) {
			if (tool._isBoardToken(this)) return !!this.layer?.active && !this.layer._draggedToken;
			return canView.call(this, user, event);
		};
		proto._onClickLeft2 = function (event) {
			if (tool._isBoardToken(this)) {
				event.stopPropagation();
				tool._openWindow();
				return;
			}
			return onClickLeft2.call(this, event);
		};
		console.log(`${Manager.id} | job-board token clicks patched`);
	}

	/**
	 * GM: create a ready-made Job Board actor (Loot: no HP, no combat, no flanking).
	 * One board actor is enough (its token can be placed on any scene), so an existing
	 * one asks for confirmation first.
	 */
	static async createBoardActor() {
		if (!game.user.isGM) return;
		const existing = game.actors.filter((a) => a.getFlag(Manager.id, "jobBoard"));
		if (existing.length) {
			const confirmed = await foundry.applications.api.DialogV2.confirm({
				window: { title: this._t("confirmCreate.title"), icon: "fa-solid fa-clipboard-list" },
				content: `<p>${foundry.utils.escapeHTML(
					this._t("confirmCreate.content", { names: existing.map((a) => a.name).join(", ") })
				)}</p>`,
				yes: { label: this._t("confirmCreate.yes") },
				no: { label: this._t("confirmCreate.no"), default: true },
				rejectClose: false
			});
			if (!confirmed) return;
		}
		const img = `${MODULE_ROOT}/img/job-board-token.webp`;
		const name = this._t("actorName");
		try {
			const actor = await Actor.implementation.create({
				name,
				type: "loot",
				img,
				flags: { [Manager.id]: { jobBoard: true } },
				prototypeToken: {
					name,
					texture: { src: img },
					actorLink: true,
					displayName: CONST.TOKEN_DISPLAY_MODES.HOVER,
					displayBars: CONST.TOKEN_DISPLAY_MODES.NONE,
					disposition: CONST.TOKEN_DISPOSITIONS.NEUTRAL,
					sight: { enabled: false }
				}
			});
			ui.notifications.info(this._t("notify.created", { name: actor?.name ?? name }));
			ui.actors?.activate?.();
		} catch (error) {
			console.error(`${Manager.id} | job-board could not create the board actor`, error);
			ui.notifications.error(this._t("notify.createFailed"));
		}
	}

	static ready() {
		game.socket.on(SOCKET_EVENT, this._onSocketMessage.bind(this));
		this._loadStories();
		Hooks.on("updateWorldTime", () => this._checkRefresh());		Hooks.on("controlToken", () => {
			if (this._detailId) this._render();
		});
		// Catch up on time that passed while no GM was online (and seed the period).
		if (this._isActiveGM()) setTimeout(() => this._checkRefresh(), 2000);
		console.log(`${Manager.id} | job-board ready`);
	}

	static _ensureStylesheet() {
		try {
			const present = [...document.querySelectorAll('link[rel="stylesheet"]')].some((l) =>
				l.getAttribute("href")?.includes("job-board.css")
			);
			if (present) return;
			const link = document.createElement("link");
			link.rel = "stylesheet";
			link.type = "text/css";
			link.href = `${MODULE_ROOT}/styles/job-board.css`;
			document.head.appendChild(link);
			console.log(`${Manager.id} | job-board stylesheet injected at runtime (manifest link missing — restart Foundry to load it normally)`);
		} catch (error) {
			console.warn(`${Manager.id} | job-board stylesheet injection failed`, error);
		}
	}

	static _t(key, data) {
		return Manager.localize(`jobBoard.${key}`, data);
	}

	static _isActiveGM() {
		return !!game.user.isGM && (game.users.activeGM ? game.users.activeGM.isSelf : true);
	}

	static async _loadStories() {
		if (this._stories) return this._stories;
		try {
			const response = await fetch(`${STORIES_PATH}?t=${Date.now()}`);
			this._stories = await response.json();
		} catch (error) {
			console.error(`${Manager.id} | job-board could not load ${STORIES_PATH}`, error);
			this._stories = {};
		}
		return this._stories;
	}

	/* -------------------------------------------- */
	/*  State / config                              */
	/* -------------------------------------------- */

	static _config() {
		try {
			return sanitizeConfig(Manager.setting(this.id, "config"));
		} catch {
			return sanitizeConfig(null);
		}
	}

	static _state() {
		try {
			const s = Manager.setting(this.id, "state");
			return {
				jobs: Array.isArray(s?.jobs) ? s.jobs : [],
				periodKey: s?.periodKey ?? null,
				generatedAt: s?.generatedAt ?? null
			};
		} catch {
			return { jobs: [], periodKey: null, generatedAt: null };
		}
	}

	/** Serialized GM write: `mutate(state)` gets a fresh copy and returns the new state (or null = no change). */
	static _updateState(mutate) {
		const run = async () => {
			const state = foundry.utils.deepClone(this._state());
			const next = await mutate(state);
			if (next) await game.settings.set(Manager.id, `${this.id}.state`, next);
			return next;
		};
		const result = this._writeQueue.then(run, run);
		this._writeQueue = result.catch(() => null);
		return result;
	}

	/* -------------------------------------------- */
	/*  Party pool + generation                     */
	/* -------------------------------------------- */

	static _partyMembers() {
		const party = game.actors.party;
		let list = party?.members?.filter((a) => a?.isOfType?.("character")) ?? [];
		if (!list.length) list = game.actors.filter((a) => a.isOfType("character") && a.hasPlayerOwner);
		return list;
	}

	/** Every statistic at least one party member is trained in (Earn Income only offers trained ones). */
	static _pool(config = this._config()) {
		const map = new Map();
		const add = (slug, label, lore, level) => {
			if (!slug || !label) return;
			const entry = map.get(slug) ?? { slug, label, lore: !!lore, bestLevel: -1, trained: [] };
			entry.bestLevel = Math.max(entry.bestLevel, level ?? 0);
			map.set(slug, entry);
		};
		for (const actor of this._partyMembers()) {
			const level = actor.level ?? 0;
			for (const skill of Object.values(actor.skills ?? {})) {
				if (skill?.proficient) add(skill.slug, skill.label, skill.lore, level);
			}
			for (const slug of EXTRA_STATISTICS) {
				const stat = actor.getStatistic(slug);
				if (stat?.proficient) add(slug, stat.label, false, level);
			}
		}
		return [...map.values()].sort((a, b) => a.label.localeCompare(b.label));
	}

	static async _generate() {
		const stories = await this._loadStories();
		const config = this._config();
		return generateJobs(this._pool(config), stories, config, this._genDeps());
	}

	static _genDeps() {
		return { makeId: () => foundry.utils.randomID(), partySize: this._partyMembers().length };
	}

	/** GM: replace every job with a fresh set. */
	static async resetJobs({ silent = false } = {}) {
		if (!game.user.isGM) return;
		const jobs = await this._generate();
		const config = this._config();
		await this._updateState(() => ({ jobs, periodKey: this._currentPeriodKey(config.refresh), generatedAt: Date.now() }));
		this._detailId = null;
		if (!silent) {
			if (jobs.length) ui.notifications.info(this._t("notify.reset", { count: jobs.length }));
			else ui.notifications.warn(this._t("notify.noPool"));
		}
	}

	/** GM: swap one job for a new one. */
	static async replaceJob(jobId) {
		if (!game.user.isGM) return;
		const stories = await this._loadStories();
		const config = this._config();
		const [fresh] = generateJobs(this._pool(config), stories, { ...config, maxJobs: 1 }, this._genDeps());
		if (!fresh) return ui.notifications.warn(this._t("notify.noPool"));
		await this._updateState((state) => {
			const index = state.jobs.findIndex((j) => j.id === jobId);
			if (index < 0) return null;
			state.jobs[index] = fresh;
			return state;
		});
		this._detailId = fresh.id;
		this._render();
	}

	static async removeJob(jobId) {
		if (!game.user.isGM) return;
		await this._updateState((state) => {
			const before = state.jobs.length;
			state.jobs = state.jobs.filter((j) => j.id !== jobId);
			return state.jobs.length === before ? null : state;
		});
		if (this._detailId === jobId) this._detailId = null;
		this._render();
	}

	static async clearTaken(jobId) {
		if (!game.user.isGM) return;
		await this._updateState((state) => {
			const job = state.jobs.find((j) => j.id === jobId);
			if (!job?.takenBy?.length) return null;
			job.takenBy = [];
			return state;
		});
	}

	/* -------------------------------------------- */
	/*  Refresh with world time                     */
	/* -------------------------------------------- */

	static _currentPeriodKey(mode) {
		try {
			const cal = game.time.calendar;
			const d = cal?.days ?? {};
			const secondsPerDay = (d.secondsPerMinute ?? 60) * (d.minutesPerHour ?? 60) * (d.hoursPerDay ?? 24);
			const c = game.time.components ?? {};
			return periodKey(mode, {
				worldTime: game.time.worldTime,
				secondsPerDay,
				dayOfWeek: c.dayOfWeek,
				daysInWeek: cal?.daysInWeek ?? d.values?.length ?? 7,
				year: c.year,
				month: c.month
			});
		} catch {
			return null;
		}
	}

	static _refreshBusy = false;

	/** Active GM: new jobs once world time enters a later day/week/month. */
	static async _checkRefresh() {
		if (!this._isActiveGM() || this._refreshBusy) return;
		const config = this._config();
		if (config.refresh === "manual") return;
		const now = this._currentPeriodKey(config.refresh);
		if (now === null) return;
		const state = this._state();
		this._refreshBusy = true;
		try {
			if (state.periodKey === null || typeof state.periodKey !== "number") {
				// First check in this mode: remember the period, post jobs only if the board is empty.
				if (!state.jobs.length) await this.resetJobs({ silent: true });
				else await this._updateState((s) => ({ ...s, periodKey: now }));
			} else if (now > state.periodKey) {
				await this.resetJobs({ silent: true });
				console.log(`${Manager.id} | job-board refreshed (${config.refresh})`);
			} else if (now < state.periodKey) {
				// Time went backwards: keep the jobs, follow the clock.
				await this._updateState((s) => ({ ...s, periodKey: now }));
			}
		} finally {
			this._refreshBusy = false;
		}
	}

	/* -------------------------------------------- */
	/*  Taking a job                                */
	/* -------------------------------------------- */

	/** The character taking jobs: controlled token's character, else the assigned one. */
	/**
	 * The character taking jobs = the selected token's character (user rule: no
	 * assigned-character fallback, so the board always shows the right taker).
	 */
	static _taker() {
		return canvas?.tokens?.controlled?.find((t) => t.actor?.isOfType?.("character") && t.actor.isOwner)?.actor ?? null;
	}

	/** Localized reason the actor can't take the job, or null. */
	static _takeBlock(job, actor, config = this._config()) {
		if (!Manager.isEnabled(EarnIncomeTool.id)) return this._t("block.earnIncomeOff");
		if (!job) return this._t("block.gone");
		if (!actor) return this._t("block.noCharacter");
		if (!actor.isOwner) return this._t("block.notOwner", { name: actor.name });
		const takenBy = job.takenBy ?? [];
		if (takenBy.some((t) => t.uuid === actor.uuid)) return this._t("block.already", { name: actor.name });
		if (isJobFull(job, config)) return this._fullReason(job, config);
		if ((actor.level ?? 0) < job.level) return this._t("block.level", { name: actor.name, level: job.level });
		if (!actor.getStatistic(job.skill)?.proficient) return this._t("block.untrained", { name: actor.name, skill: job.skillLabel });
		return null;
	}

	static _fullReason(job, config) {
		const takenBy = job.takenBy ?? [];
		const limit = jobLimit(job);
		if (limit === 1 && takenBy.length) return this._t("block.taken", { name: takenBy[0].name });
		return this._t("block.full", { count: limit });
	}

	static async takeJob(jobId) {
		const config = this._config();
		const job = this._state().jobs.find((j) => j.id === jobId);
		const actor = this._taker();
		const block = this._takeBlock(job, actor, config);
		if (block) return ui.notifications.warn(block);

		const values = { skill: job.skill, level: job.level, days: jobDays(job, config) };
		if (config.lockDetails) {
			const claim = await this._claim(job.id, actor);
			if (!claim.ok) return ui.notifications.warn(claim.reason ?? this._t("notify.claimFailed"));
			this._detailId = null;
			this._render();
			try {
				await EarnIncomeTool.roll(actor, values);
			} catch (error) {
				console.error(`${Manager.id} | job-board earn income roll failed`, error);
				ui.notifications.error(this._t("notify.rollFailed"));
			}
			return;
		}
		// Unlocked: open Earn Income pre-filled; the job is claimed when it is rolled.
		EarnIncomeTool.execute(actor, {
			prefill: values,
			beforeRoll: async () => {
				const claim = await this._claim(job.id, actor);
				if (!claim.ok) ui.notifications.warn(claim.reason ?? this._t("notify.claimFailed"));
				else {
					this._detailId = null;
					this._render();
				}
				return claim.ok;
			}
		});
	}

	/** Claim through the GM (single writer). Resolves {ok, reason}. */
	static _claim(jobId, actor) {
		const payload = { jobId, actorUuid: actor.uuid, name: actor.name };
		if (game.user.isGM) return this._gmClaim(payload, game.user.id);
		return new Promise((resolve) => {
			const gm = game.users.activeGM ?? game.users.find((u) => u.isGM && u.active);
			if (!gm) return resolve({ ok: false, reason: this._t("notify.noGm") });
			const requestId = foundry.utils.randomID();
			const timer = setTimeout(() => {
				this._pending.delete(requestId);
				resolve({ ok: false, reason: this._t("notify.noGm") });
			}, GM_RESPONSE_TIMEOUT_MS);
			this._pending.set(requestId, { resolve, timer });
			game.socket.emit(SOCKET_EVENT, { action: SOCKET_CLAIM, requestId, ...payload }, { recipients: [gm.id] });
		});
	}

	static async _gmClaim({ jobId, actorUuid, name }, userId) {
		let result = { ok: false, reason: this._t("block.gone") };
		try {
			const actor = await fromUuid(actorUuid);
			const user = game.users.get(userId);
			if (!actor?.isOfType?.("character") || !user || !actor.testUserPermission(user, "OWNER")) {
				return { ok: false, reason: this._t("block.notOwner", { name: name ?? "?" }) };
			}
			const config = this._config();
			await this._updateState((state) => {
				const job = state.jobs.find((j) => j.id === jobId);
				if (!job) return null;
				job.takenBy ??= [];
				if (job.takenBy.some((t) => t.uuid === actorUuid)) {
					result = { ok: false, reason: this._t("block.already", { name: actor.name }) };
					return null;
				}
				if (isJobFull(job, config)) {
					result = { ok: false, reason: this._fullReason(job, config) };
					return null;
				}
				job.takenBy.push({ uuid: actorUuid, name: actor.name });
				result = { ok: true };
				return state;
			});
		} catch (error) {
			console.error(`${Manager.id} | job-board claim failed`, error);
			result = { ok: false, reason: this._t("notify.claimFailed") };
		}
		return result;
	}

	static _onSocketMessage(data, userId) {
		try {
			if (data?.action === SOCKET_CLAIM) {
				if (!this._isActiveGM()) return;
				this._gmClaim(data, userId).then((result) =>
					game.socket.emit(SOCKET_EVENT, { action: SOCKET_CLAIM_RESULT, requestId: data.requestId, result }, { recipients: [userId] })
				);
			} else if (data?.action === SOCKET_CLAIM_RESULT) {
				const pending = this._pending.get(data.requestId);
				if (!pending) return;
				clearTimeout(pending.timer);
				this._pending.delete(data.requestId);
				pending.resolve(data.result ?? { ok: false });
			}
		} catch (error) {
			console.error(`${Manager.id} | job-board socket handler failed`, error);
		}
	}

	/* -------------------------------------------- */
	/*  Settings view                               */
	/* -------------------------------------------- */

	static _toggleSettings() {
		if (!game.user.isGM) return;
		this._view = this._view === "settings" ? "board" : "settings";
		this._detailId = null;
		this._renderNow();
	}

	static _readForm(form) {
		const data = new foundry.applications.ux.FormDataExtended(form).object;
		return {
			maxJobs: data.maxJobs,
			minLevel: data.minLevel,
			maxLevel: data.maxLevel,
			minDays: data.minDays,
			maxDays: data.maxDays,
			refresh: data.refresh,
			ignoreLimit: !!data.ignoreLimit,
			lockDetails: !!data.lockDetails,
			ignoreDays: !!data.ignoreDays,
			levelWeights: { low: data.weightLow, mid: data.weightMid, high: data.weightHigh }
		};
	}

	/** Save the settings form. Returns false when invalid. */
	static async _saveSettings(form, { stay = false } = {}) {
		if (!game.user.isGM) return false;
		const raw = this._readForm(form);
		if (Number(raw.minLevel) > Number(raw.maxLevel)) {
			ui.notifications.warn(this._t("settings.levelInvalid"));
			return false;
		}
		if (Number(raw.minDays) > Number(raw.maxDays)) {
			ui.notifications.warn(this._t("settings.daysInvalid"));
			return false;
		}
		const before = this._config();
		const config = sanitizeConfig(raw);
		await game.settings.set(Manager.id, `${this.id}.config`, config);
		// New refresh mode starts counting from now (no instant reset).
		if (config.refresh !== before.refresh) {
			const key = this._currentPeriodKey(config.refresh);
			await this._updateState((s) => ({ ...s, periodKey: key }));
		}
		if (!stay) {
			this._view = "board";
			this._renderNow();
		}
		return true;
	}

	/* -------------------------------------------- */
	/*  Window management                           */
	/* -------------------------------------------- */

	static _openWindow() {
		if (!Manager.isEnabled(this.id)) return;
		// Opens only with your character's token selected, so the board shows the right
		// taker. GMs may open it without one to manage the board (taking still needs a token).
		if (!game.user.isGM && !this._taker()) {
			ui.notifications.warn(this._t("notify.selectToken"));
			return;
		}
		if (!this._window) this._window = new JobBoardWindow();
		if (!this._window.rendered) {
			this._view = "board";
			this._detailId = null;
		}
		this._loadStories();
		this._window.render({ force: true }).catch((error) => console.error(`${Manager.id} | job-board render failed`, error));
	}

	static _closeWindow() {
		if (this._window) {
			this._window.close().catch(() => null);
			this._window = null;
		}
	}

	static _toggleWindow() {
		if (this._window?.rendered) this._closeWindow();
		else this._openWindow();
	}

	/** Live updates — never while the settings form is open (would wipe edits). */
	static _render() {
		if (this._view === "settings") return;
		this._renderNow();
	}

	static _renderNow() {
		try {
			if (this._window?.rendered) {
				this._window.render({ focus: false })?.catch?.((error) => console.error(`${Manager.id} | job-board render failed`, error));
			}
		} catch (error) {
			console.error(`${Manager.id} | job-board render failed`, error);
		}
	}

	/* -------------------------------------------- */
	/*  Context                                     */
	/* -------------------------------------------- */

	/** "Low 0–1 · Mid 2–3 · High 4–5" for the settings hint (empty tiers say so). */
	static _tierRanges(config) {
		const groups = [[], [], []];
		for (const [level, tier] of levelTiers(config.minLevel, config.maxLevel)) groups[tier].push(level);
		const range = (g) => (!g.length ? this._t("settings.tierNone") : g.length === 1 ? `${g[0]}` : `${g[0]}–${g[g.length - 1]}`);
		return { low: range(groups[0]), mid: range(groups[1]), high: range(groups[2]) };
	}

	/** Scroll position/direction per job, kept across re-renders (each render replaces the element). */
	static _autoScrollState = new Map();

	/**
	 * Slow up/down auto-scroll for note text that doesn't fit (Party Hub IWR pattern):
	 * pause → glide down → pause → glide up. Paused while the note is hovered (wheel
	 * scrolls manually then). Detached-window-safe rAF; stops once the element is gone.
	 */
	static _autoScroll(el, key, hoverTarget = el) {
		const SPEED = 12; // px per second
		const PAUSE = 1800; // ms at each end
		const frame = (fn) => (el.ownerDocument?.defaultView ?? window).requestAnimationFrame(fn);
		let state = this._autoScrollState.get(key);
		if (!state) {
			state = { pos: 0, dir: 1, pauseUntil: Date.now() + PAUSE };
			this._autoScrollState.set(key, state);
		}
		el.scrollTop = Math.round(state.pos);
		let last = null;
		let hovered = hoverTarget.matches(":hover");
		hoverTarget.addEventListener("pointerenter", () => (hovered = true));
		hoverTarget.addEventListener("pointerleave", () => {
			hovered = false;
			state.pos = el.scrollTop;
			last = null;
			state.pauseUntil = Date.now() + PAUSE;
		});
		el.addEventListener("scroll", () => {
			if (hovered) state.pos = el.scrollTop;
		});
		const step = () => {
			if (!el.isConnected) return;
			const now = Date.now();
			const max = el.scrollHeight - el.clientHeight;
			if (max <= 1 || hovered || now < state.pauseUntil) {
				last = null;
				return frame(step);
			}
			if (last !== null) {
				state.pos = Math.min(max, Math.max(0, state.pos + (state.dir * SPEED * (now - last)) / 1000));
				// Whole pixels only: fractional scroll offsets render the text blurry.
				el.scrollTop = Math.round(state.pos);
				if ((state.dir > 0 && state.pos >= max) || (state.dir < 0 && state.pos <= 0)) {
					state.dir = -state.dir;
					state.pauseUntil = now + PAUSE;
					last = null;
					return frame(step);
				}
			}
			last = now;
			frame(step);
		};
		frame(step);
	}

	static _daysLabel(days) {
		return this._t(days === 1 ? "day" : "days", { days });
	}

	static _context() {
		const isGM = game.user.isGM;
		const config = this._config();
		if (this._view === "settings" && isGM) {
			const pool = this._pool(config);
			return {
				settingsView: true,
				isGM,
				config,
				refreshOptions: REFRESH_MODES.map((value) => ({
					value,
					label: this._t(`settings.refresh.${value}`),
					selected: value === config.refresh
				})),
				poolText: pool.length ? pool.map((p) => p.label).join(", ") : this._t("settings.poolEmpty"),
				calendaria: !!game.modules.get("calendaria")?.active,
				tierRanges: this._tierRanges(config)
			};
		}

		const state = this._state();
		const jobs = state.jobs.map((job) => {
			const takenBy = job.takenBy ?? [];
			const closed = isJobFull(job, config);
			let stamp = "";
			const limit = jobLimit(job);
			if (closed) stamp = limit === 1 ? this._t("takenBy", { name: takenBy[0]?.name ?? "" }) : this._t("full");
			let takenCount = "";
			if (!closed && takenBy.length) {
				takenCount = config.ignoreLimit
					? this._t("takenCount", { count: takenBy.length })
					: this._t("takenOf", { count: takenBy.length, max: limit });
			}
			const spots = config.ignoreLimit
				? this._t("spotsAny")
				: this._t(limit === 1 ? "spotsOne" : "spots", { count: limit });
			// Older jobs have no style; old "brass"/colour pins are still valid pin styles.
			const style = NOTE_STYLES.includes(job.style) ? job.style : "plain";
			const pin = PIN_STYLES.includes(job.pin) ? job.pin : "red";
			return { ...job, style, pin, seal: pin === "seal", days: jobDays(job, config), daysLabel: this._daysLabel(jobDays(job, config)), closed, stamp, takenCount, spots };
		});

		let detail = null;
		const job = jobs.find((j) => j.id === this._detailId);
		if (job) {
			const actor = this._taker();
			const block = this._takeBlock(job, actor, config);
			detail = {
				...job,
				// A full job only shows who took it (no "Taking it as" line).
				takerName: job.closed ? "" : actor?.name ?? "",
				takenNames: (job.takenBy ?? []).map((t) => t.name).join(", "),
				canTake: !block,
				block: block ?? "",
				takeLabel: config.lockDetails ? this._t("takeRoll") : this._t("take"),
				takeHint: config.lockDetails ? this._t("takeRollHint") : this._t("takeHint")
			};
		} else {
			this._detailId = null;
		}

		return { settingsView: false, isGM, jobs, detail, empty: !jobs.length };
	}
}

/* -------------------------------------------- */
/*  Window                                      */
/* -------------------------------------------- */

const { HandlebarsApplicationMixin, ApplicationV2 } = foundry.applications.api;

class JobBoardWindow extends rememberWindowPosition(HandlebarsApplicationMixin(ApplicationV2)) {
	static DEFAULT_OPTIONS = {
		id: "vibe-job-board",
		// Root part discards the template's outer element: scope CSS from this frame class.
		classes: ["vibe-job-board"],
		position: { width: 780, height: 600 },
		window: {
			icon: "fa-solid fa-clipboard-list",
			resizable: true,
			minimizable: true
		}
	};

	static PARTS = {
		body: { template: TEMPLATE, root: true }
	};

	get title() {
		const base = Manager.localize("jobBoard.title");
		return JobBoardTool._view === "settings" ? `${base} — ${Manager.localize("jobBoard.settings.title")}` : base;
	}

	_prepareContext() {
		return JobBoardTool._context();
	}

	async _onFirstRender(context, options) {
		await super._onFirstRender?.(context, options);
		if (!game.user.isGM) return;
		const header = this.window?.header;
		if (!header || header.querySelector(".jb-settings-btn")) return;
		const button = document.createElement("button");
		button.type = "button";
		button.className = "header-control icon fa-solid fa-gear jb-settings-btn";
		button.dataset.tooltip = Manager.localize("jobBoard.settings.title");
		button.setAttribute("aria-label", Manager.localize("jobBoard.settings.title"));
		button.addEventListener("click", (event) => {
			event.stopPropagation();
			JobBoardTool._toggleSettings();
		});
		const close = this.window.close ?? header.querySelector('[data-action="close"]');
		header.insertBefore(button, close ?? null);
	}

	_onRender(context, options) {
		const root = this.element;
		if (!root) return;
		const titleEl = this.window?.title;
		if (titleEl) titleEl.textContent = this.title;
		this.window?.header?.querySelector(".jb-settings-btn")?.classList.toggle("jb-active", JobBoardTool._view === "settings");

		// Stylesheet delivery probe (see AGENTS.md: new stylesheets may not land).
		try {
			const sheets = [...document.styleSheets].filter((s) => s.href?.includes("job-board.css"));
			const board = root.querySelector(".jb-board");
			console.log(`${Manager.id} | job-board stylesheet sheets=${sheets.length} layout=${board ? getComputedStyle(board).display : "n/a"}`);
		} catch {
			/* probe only */
		}

		// Notes → open the contract; overflowing text auto-scrolls.
		root.querySelectorAll(".jb-note[data-job-id]").forEach((note) => {
			const text = note.querySelector(".jb-note-text");
			if (text) JobBoardTool._autoScroll(text, note.dataset.jobId, note);
			const open = () => {
				JobBoardTool._detailId = note.dataset.jobId;
				JobBoardTool._renderNow();
			};
			note.addEventListener("click", open);
			note.addEventListener("keydown", (event) => {
				if (event.key === "Enter" || event.key === " ") {
					event.preventDefault();
					open();
				}
			});
		});

		const on = (selector, handler) =>
			root.querySelectorAll(selector).forEach((el) =>
				el.addEventListener("click", (event) => {
					event.preventDefault();
					event.stopPropagation();
					handler(el, event);
				})
			);

		on("[data-jb-close]", () => {
			JobBoardTool._detailId = null;
			JobBoardTool._renderNow();
		});
		root.querySelector(".jb-overlay")?.addEventListener("click", (event) => {
			if (event.target.classList.contains("jb-overlay")) {
				JobBoardTool._detailId = null;
				JobBoardTool._renderNow();
			}
		});
		on("[data-jb-take]", (el) => JobBoardTool.takeJob(el.dataset.jbTake));
		on("[data-jb-replace]", (el) => JobBoardTool.replaceJob(el.dataset.jbReplace));
		on("[data-jb-remove]", (el) => JobBoardTool.removeJob(el.dataset.jbRemove));
		on("[data-jb-clear]", (el) => JobBoardTool.clearTaken(el.dataset.jbClear));
		on("[data-jb-post]", () => JobBoardTool.resetJobs());
		on("[data-jb-create-actor]", () => JobBoardTool.createBoardActor());

		// Settings view.
		const form = root.querySelector("form.jb-settings");
		if (form) {
			form.addEventListener("submit", (event) => event.preventDefault());
			// Days range is unused while the day requirement is ignored: lock + dim it live.
			// readOnly, not disabled: disabled inputs drop out of the form data, which
			// would reset the saved range to the defaults on Save.
			const ignoreDays = form.querySelector('input[name="ignoreDays"]');
			ignoreDays?.addEventListener("change", () => {
				const locked = ignoreDays.checked;
				form.querySelectorAll(".jb-days-row").forEach((el) => el.classList.toggle("jb-dim", locked));
				form.querySelectorAll('input[name="minDays"], input[name="maxDays"]').forEach((input) => {
					input.readOnly = locked;
					input.tabIndex = locked ? -1 : 0;
					if (locked) input.blur();
				});
			});
			form.querySelectorAll("input").forEach((input) =>
				input.addEventListener("keydown", (event) => {
					if (event.key === "Enter") event.preventDefault();
				})
			);
			on("[data-jb-save]", () => JobBoardTool._saveSettings(form));
			on("[data-jb-back]", () => {
				JobBoardTool._view = "board";
				JobBoardTool._renderNow();
			});
			on("[data-jb-reset]", async () => {
				// Reset uses the values on screen: save them first.
				if (!(await JobBoardTool._saveSettings(form, { stay: true }))) return;
				await JobBoardTool.resetJobs();
				JobBoardTool._view = "board";
				JobBoardTool._renderNow();
			});
		}
	}
}
