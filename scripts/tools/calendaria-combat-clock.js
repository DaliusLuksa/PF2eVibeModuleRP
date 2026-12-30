import { Manager } from "../core/manager.js";

const SOCKET_EVENT = `module.${Manager.id}`;
const SOCKET_ACTION_CLOCK_REQUEST = "calendariaClockRequest";
const SOCKET_ACTION_HEARTBEAT = "calendariaClockHeartbeat";
const SOCKET_ACTION_TIME_SYNC = "calendariaClockTimeSync";
/** A client further behind the GM's clock than this (seconds) asks the GM for a time sync. */
const TIME_SYNC_TOLERANCE_SEC = 5;
/** Heartbeat never fires faster than this, even if Calendaria's interval is 1 s. */
const MIN_HEARTBEAT_SEC = 10;
/** Our own watchdog save is abandoned (busy flag released) after this long. */
const WATCHDOG_SAVE_TIMEOUT_MS = 20000;
/** Fallback join request if `calendaria.ready` never reaches us. */
const JOIN_REQUEST_FALLBACK_MS = 20000;
/**
 * TEMPORARY save diagnostics (2026-12-19): on GM clients, log every world-time save
 * (`game.time.advance`) — who made it, how long it took, whether it ever finished — plus
 * socket disconnects, to find why Calendaria's own commit stops landing on the friend's
 * server. Set to false (or remove the block) once the cause is known.
 */
const SAVE_DIAGNOSTICS = true;
/** A save still unfinished after this long gets a "STILL PENDING" line. */
const SAVE_PENDING_WARN_MS = 20000;

/**
 * Calendaria Combat Clock — tri-state combat time for the real-time clock.
 *
 * Modes:
 *  - pause    → clock stops during combat, 0s advance (native 6s is blocked)
 *  - realtime → clock keeps running during combat (Calendaria's native flag = true)
 *  - rounds   → clock PAUSED during combat but we synthesize secondsPerRound per round (6s)
 *
 * Also adds hudSeconds toggle → forces calendaria displayFormats.hudTime to time24Sec.
 * Implemented as a VibeModuleRP patch so Data/modules/calendaria is never edited.
 *
 * Clock sync repair (heartbeat + save watchdog):
 *  - Calendaria's real-time clock only reaches the world through the Primary GM's
 *    periodic commit (`game.time.advance` every `timeAdvanceInterval` s). That commit
 *    is guarded by a private `#committing` flag that is only cleared when the save's
 *    promise settles — a save whose server reply is lost (tunnel hiccup) never settles,
 *    so every later commit is skipped while the GM's own HUD (worldTime + unsaved
 *    seconds) keeps ticking. Clients then sit frozen between manual changes.
 *  - Every interval the Primary GM checks the unsaved seconds; above one interval's
 *    worth it saves them itself (Calendaria's `#reconcileCommit` absorbs the delta),
 *    then broadcasts the clock state (Calendaria's native `clockUpdate`) plus its
 *    combat state so clients correct their running flag and log combat mismatches.
 *  - Joiners ask for the state once Calendaria's own `calendaria.ready` fired (its
 *    clock listener only exists from then on).
 *  - The heartbeat also carries the GM's clock time. A client more than
 *    TIME_SYNC_TOLERANCE_SEC behind asks the GM for a time sync; the GM saves its
 *    unsaved seconds to world time, which snaps every client onto the GM's time
 *    (clients can't write world time or Calendaria's private counter themselves).
 *  - Every save we do ourselves (watchdog, time sync, join flush) goes through
 *    `_saveUnsaved`: one save at a time, 20 s timeout, so a hanging save can never
 *    block a reply.
 */
export class CalendariaCombatClockTool {
	static id = "calendaria-combat-clock";
	static category = "calendaria-combat-clock";
	static enabledDefault = true;

	static settings = [
		{
			key: "mode",
			type: String,
			default: "rounds",
			scope: "world",
			config: true,
			choices: {
				pause: "Pause during combat (no time passes)",
				realtime: "Real-time during combat (wall-clock)",
				rounds: "Per-round (6 s per round, no drift)"
			},
			requiresReload: false,
			onChange: () => CalendariaCombatClockTool._onModeChanged()
		},
		{
			key: "hudSeconds",
			type: Boolean,
			default: false,
			scope: "world",
			config: true,
			requiresReload: false,
			onChange: () => CalendariaCombatClockTool._applyHudSeconds()
		}
	];

	static _hudBackup = null;
	static _lastRound = null;

	/** Heartbeat interval id (runs on every GM client; only the Primary GM acts). */
	static _heartbeatId = null;
	static _heartbeatMs = 0;
	/** One of our own saves (watchdog / time sync / join flush) in flight. */
	static _saveBusy = false;
	/** Date.now() when unsaved seconds were first seen above the threshold (diagnostics). */
	static _stuckSince = null;
	/** Client side: last logged combat-mismatch key, so the warning isn't repeated every beat. */
	static _lastMismatchKey = null;
	static _calendariaReady = false;
	/** Save diagnostics state (see SAVE_DIAGNOSTICS). */
	static _diag = { nextId: 1, inflight: new Map(), lastCalendariaStart: 0, lastCalendariaEnd: 0 };
	/** Label for the next `game.time.advance` call made by this tool (read synchronously). */
	static _diagLabel = null;

	static init() {}

	static ready() {
		if (!game.modules.get("calendaria")?.active) return;
		this._syncCalendariaFlag();
		this._applyHudSeconds();

		Hooks.on("combatStart", this._onCombatStart.bind(this));
		Hooks.on("combatRound", this._onCombatRound.bind(this));
		Hooks.on("combatTurn", this._onCombatTurn.bind(this));
		Hooks.on("updateCombat", this._onUpdateCombat.bind(this));
		Hooks.on("deleteCombat", this._onDeleteCombat.bind(this));

		try { game.socket?.on(SOCKET_EVENT, this._onSocketMessage.bind(this)); } catch {}

		// Calendaria registers its clock listener only at the END of its async ready
		// (after calendar/migrations/notes load), then fires `calendaria.ready`. Any
		// state sent earlier is dropped, so sync from that point instead of fixed timers.
		Hooks.once("calendaria.ready", () => {
			this._calendariaReady = true;
			this._joinSync();
		});
		// Fallback only if the hook never reached us (the heartbeat covers anything else).
		setTimeout(() => { if (!this._calendariaReady) this._joinSync(); }, JOIN_REQUEST_FALLBACK_MS);

		if (game.user.isGM) {
			this._installSaveDiagnostics();
			this._startHeartbeat();
			Hooks.on("updateSetting", setting => {
				if (setting?.key === "calendaria.timeAdvanceInterval") this._startHeartbeat();
			});
		}
	}

	/** Join sync: GM re-announces its state, players ask the Primary GM for it. */
	static _joinSync() {
		if (this._isPrimaryGM()) this._rebroadcastClockState();
		else this._requestClockState();
	}

	static get _mode() {
		try { return game.settings.get(Manager.id, `${this.id}.mode`) ?? "pause"; } catch { return "pause"; }
	}
	static get _hudSeconds() {
		try { return !!game.settings.get(Manager.id, `${this.id}.hudSeconds`); } catch { return false; }
	}
	static get _enabled() {
		return Manager.isEnabled(this.id);
	}

	static _onModeChanged() {
		this._syncCalendariaFlag();
		if (this._isPrimaryGM()) setTimeout(() => this._rebroadcastClockState(), 1000);
	}

	static _syncCalendariaFlag() {
		if (!game.modules.get("calendaria")?.active) return;
		try {
			const mode = this._mode;
			const shouldRun = mode === "realtime";
			const current = game.settings.get("calendaria", "clockRunDuringCombat");
			if (current !== shouldRun && game.user.isGM) {
				game.settings.set("calendaria", "clockRunDuringCombat", shouldRun).catch(e => console.warn(`${Manager.id} | could not sync clockRunDuringCombat`, e));
			}
		} catch (e) {
			console.warn(`${Manager.id} | calendaria sync failed`, e);
		}
	}

	static async _applyHudSeconds() {
		if (!game.modules.get("calendaria")?.active) return;
		if (!game.user.isGM) return;
		try {
			const wantSeconds = this._hudSeconds;
			const formats = game.settings.get("calendaria", "displayFormats");
			if (!formats || typeof formats !== "object") return;
			if (!this._hudBackup) {
				this._hudBackup = foundry.utils.deepClone(formats.hudTime ?? { gm: "time24", player: "time24" });
			}
			const hud = formats.hudTime;
			if (!hud) return;
			const target = wantSeconds ? "time24Sec" : this._hudBackup.gm ?? "time24";
			const playerTarget = wantSeconds ? "time24Sec" : this._hudBackup.player ?? "time24";
			if (hud.gm === target && hud.player === playerTarget) return;
			const next = foundry.utils.deepClone(formats);
			next.hudTime = { gm: target, player: playerTarget };
			await game.settings.set("calendaria", "displayFormats", next);
			try { Hooks.callAll("calendaria.displayFormatsChanged"); } catch {}
		} catch (e) {
			console.warn(`${Manager.id} | hudSeconds patch failed`, e);
		}
	}

	static _secondsPerRound() {
		try {
			const cal = game.time?.calendar;
			if (cal?.secondsPerRound) return cal.secondsPerRound;
			if (cal?.days?.secondsPerRound) return cal.days.secondsPerRound;
			return CONFIG.time?.roundTime ?? 6;
		} catch { return 6; }
	}

	static _onCombatStart(combat) {
		this._lastRound = combat?.round ?? 0;
	}

	static _onCombatRound(combat, updateData, updateOptions) {
		if (!this._enabled) return;
		const mode = this._mode;
		if (mode === "realtime") return;
		if (!game.user.isActiveGM) return;
		if (updateOptions?.worldTime) updateOptions.worldTime.delta = 0;
	}

	static _onCombatTurn(combat, updateData, updateOptions) {
		if (!this._enabled) return;
		if (this._mode === "realtime") return;
		if (!game.user.isActiveGM) return;
		if (updateOptions?.worldTime?.delta) updateOptions.worldTime.delta = 0;
	}

	static async _onUpdateCombat(combat, changed, options, userId) {
		if (!this._enabled) return;
		if (this._mode !== "rounds") return;
		if (!game.user.isActiveGM) return;
		if (!("round" in changed)) return;
		const newRound = changed.round;
		if (!combat?.started) return;
		if (newRound <= 1 && this._lastRound === null) {
			this._lastRound = newRound;
			return;
		}
		if (this._lastRound !== null && newRound <= this._lastRound) {
			this._lastRound = newRound;
			return;
		}
		this._lastRound = newRound;
		if (newRound === 1) return;
		const secs = this._secondsPerRound();
		try {
			this._diagLabel = "VibeModuleRP round";
			await game.time.advance(secs);
		} catch (e) {
			console.warn(`${Manager.id} | round advance failed`, e);
		}
	}

	static _onDeleteCombat(combat) {
		this._lastRound = null;
		// Re-announce the post-combat clock truth (running or stopped) so any
		// client that drifted matches the GM again after every fight.
		if (this._isPrimaryGM()) setTimeout(() => this._rebroadcastClockState(), 1500);
	}

	/**
	 * Calendaria's own Primary-GM election, read from the 3ds-atlas library it requires
	 * (`3ds-atlas.primaryGM` override if that GM is online, else core `game.users.activeGM`).
	 * The old `calendaria.primaryGM` setting no longer exists. Fallback: core active GM.
	 */
	static _isPrimaryGM() {
		try {
			if (!game.user?.isGM) return false;
			const atlas = globalThis.ATLAS?.isPrimaryGM;
			if (typeof atlas === "boolean") return atlas;
		} catch {}
		return !!game.user?.isActiveGM;
	}

	/** Same test as Calendaria's private `#combatBlocks` getter, on this client. */
	static _combatBlocks() {
		try {
			return !!game.combat?.started && !game.settings.get("calendaria", "clockRunDuringCombat");
		} catch { return false; }
	}

	/** Calendaria's commit interval in seconds (`timeAdvanceInterval`, default 60). */
	static _advanceIntervalSec() {
		try {
			const v = Number(game.settings.get("calendaria", "timeAdvanceInterval"));
			return Number.isFinite(v) && v > 0 ? v : 60;
		} catch { return 60; }
	}

	/** (Re)start the GM heartbeat at Calendaria's interval (clamped to MIN_HEARTBEAT_SEC). */
	static _startHeartbeat() {
		const ms = Math.max(MIN_HEARTBEAT_SEC, this._advanceIntervalSec()) * 1000;
		if (this._heartbeatId && ms === this._heartbeatMs) return;
		if (this._heartbeatId) clearInterval(this._heartbeatId);
		this._heartbeatMs = ms;
		this._heartbeatId = setInterval(() => this._heartbeat(), ms);
	}

	/** Primary GM, every interval: save-watchdog first, then broadcast the clock state. */
	static async _heartbeat() {
		if (!this._enabled) return;
		if (!game.modules.get("calendaria")?.active) return;
		if (!this._isPrimaryGM()) return;
		const tc = this._timeClock();
		if (!tc) return;
		try {
			await this._watchdog(tc);
		} catch (e) {
			console.warn(`${Manager.id} | calendaria watchdog failed`, e);
		}
		this._broadcastState(tc);
	}

	/**
	 * Save unsaved real-time seconds when Calendaria's own commit stopped landing.
	 * Normal operation keeps unsaved ≤ one interval's worth (accumulate → commit), so
	 * anything clearly above that means commits are being skipped.
	 */
	static async _watchdog(tc) {
		if (this._saveBusy) return;
		if (!tc.running || this._combatBlocks()) { this._stuckSince = null; return; }
		const intervalSec = this._advanceIntervalSec();
		if (intervalSec <= 1) return; // Calendaria's direct mode advances every second itself
		const speed = typeof tc.realTimeSpeed === "number" && tc.realTimeSpeed > 0 ? tc.realTimeSpeed : 1;
		const unsaved = Math.floor((tc.predictedWorldTime ?? game.time.worldTime) - game.time.worldTime);
		// Two intervals' worth: a normal (even slow) in-flight commit never reaches it, so we
		// never save on top of a commit that is about to land (that would double-count).
		const threshold = intervalSec * 2 * speed;
		if (unsaved <= threshold) { this._stuckSince = null; return; }
		this._stuckSince ??= Date.now();
		const saved = await this._saveUnsaved(tc, "watchdog");
		if (saved > 0) {
			const stuckFor = Math.round((Date.now() - this._stuckSince) / 1000);
			console.log(`${Manager.id} | Calendaria clock: commit not landing — watchdog saved ${saved}s of real-time clock to world time (unsaved above ${threshold}s, first seen ${stuckFor}s ago)${this._diagSummary()}`);
		}
	}

	/**
	 * Save the GM's unsaved real-time seconds to world time (one save at a time, with a
	 * timeout so a hanging save never blocks the caller). Calendaria's `#reconcileCommit`
	 * subtracts the delta from its own counters on every client, so every client ends
	 * on the GM's clock time. Returns the seconds saved (0 = nothing saved / busy / failed).
	 */
	static async _saveUnsaved(tc, reason) {
		if (this._saveBusy) return 0;
		const unsaved = Math.floor((tc.predictedWorldTime ?? game.time.worldTime) - game.time.worldTime);
		if (!(unsaved >= 1)) return 0;
		this._saveBusy = true;
		try {
			this._diagLabel = `VibeModuleRP ${reason}`;
			await Promise.race([
				game.time.advance(unsaved),
				new Promise((_, reject) => setTimeout(() => reject(new Error(`${reason} save timed out`)), WATCHDOG_SAVE_TIMEOUT_MS))
			]);
			return unsaved;
		} catch (e) {
			console.warn(`${Manager.id} | Calendaria clock: ${reason} save of ${unsaved}s failed`, e);
			return 0;
		} finally {
			this._saveBusy = false;
		}
	}

	/** Our heartbeat (running + combat state) first, then Calendaria's native clockUpdate. */
	static _broadcastState(tc) {
		try {
			const running = !!tc.running;
			const ratio = typeof tc.increment === "number" ? tc.increment : 1;
			const combat = game.combat;
			game.socket.emit(SOCKET_EVENT, {
				action: SOCKET_ACTION_HEARTBEAT,
				running,
				combatId: combat?.id ?? null,
				combatStarted: !!combat?.started,
				hostTime: Math.floor(tc.predictedWorldTime ?? game.time.worldTime),
				worldTime: game.time.worldTime
			});
			game.socket.emit("module.calendaria", { type: "clockUpdate", data: { running, ratio } });
		} catch (e) {
			console.warn(`${Manager.id} | calendaria heartbeat broadcast failed`, e);
		}
	}

	/** Client side: log clock-state corrections and combat mismatches (visible console.log). */
	static _onHeartbeat(data) {
		if (!this._enabled) return;
		const tc = this._timeClock();
		if (!tc) return;
		if (!!tc.running !== !!data.running) {
			console.log(`${Manager.id} | Calendaria clock: local state was ${tc.running ? "running" : "stopped"}, GM says ${data.running ? "running" : "stopped"} — correcting`);
		}
		const local = game.combat;
		const localBlocks = this._combatBlocks();
		let key = null;
		if (data.running && localBlocks && (!data.combatStarted || data.combatId !== local?.id)) {
			key = `${local?.id}|${data.combatId}|${data.combatStarted}`;
			if (key !== this._lastMismatchKey) {
				const gmSide = data.combatStarted ? `GM's combat is ${data.combatId}` : "GM has no started combat";
				console.log(`${Manager.id} | Calendaria clock: paused on this client — your combat tracker shows started combat ${local?.id} ("${local?.name ?? ""}", round ${local?.round}) but ${gmSide}. Calendaria blocks ticking while the client sees a started combat.`);
			}
		}
		this._lastMismatchKey = key;

		// Time check: only while the GM's clock runs and nothing pauses it here. A client
		// that was stopped until this beat has no unsaved seconds, so its time = worldTime.
		if (data.running && !localBlocks && typeof data.hostTime === "number") {
			const localTime = tc.running ? (tc.predictedWorldTime ?? game.time.worldTime) : game.time.worldTime;
			const behind = Math.floor(data.hostTime - localTime);
			if (behind > TIME_SYNC_TOLERANCE_SEC) {
				console.log(`${Manager.id} | Calendaria clock: ${behind}s behind the GM — requesting time sync`);
				try { game.socket.emit(SOCKET_EVENT, { action: SOCKET_ACTION_TIME_SYNC, behind }); } catch {}
			}
		}
	}

	/** Primary GM: a client is behind — save the GM's unsaved seconds so it snaps to the GM's time. */
	static async _onTimeSyncRequest(data, senderId) {
		if (!this._enabled) return;
		if (!this._isPrimaryGM()) return;
		const tc = this._timeClock();
		if (!tc?.running || this._combatBlocks()) return;
		const saved = await this._saveUnsaved(tc, "time sync");
		if (saved > 0) {
			const who = game.users.get(senderId)?.name ?? senderId;
			console.log(`${Manager.id} | Calendaria clock: time sync — saved ${saved}s for ${who} (was ${data?.behind ?? "?"}s behind)`);
		}
	}

	/* -------------------------------------------- */
	/*  TEMPORARY save diagnostics                  */
	/* -------------------------------------------- */

	/**
	 * GM clients: wrap this client's `game.time.advance` (own property over the GameTime
	 * method; the caller still gets the ORIGINAL promise, rejections included) and log
	 * every save as one line when it settles, a "STILL PENDING" line if it hasn't after
	 * SAVE_PENDING_WARN_MS, and socket disconnects/reconnects. The question to answer:
	 * when Calendaria stops landing commits, is its save hanging (pending forever) or is
	 * it never attempted at all — and does it start right after a disconnect or right
	 * after one of our own saves?
	 */
	static _installSaveDiagnostics() {
		if (!SAVE_DIAGNOSTICS) return;
		const time = game.time;
		if (!time || typeof time.advance !== "function" || time._vibeSaveDiag) return;
		const original = time.advance;
		const tool = this;
		time.advance = function (delta, options) {
			const label = tool._diagLabel;
			tool._diagLabel = null;
			const promise = original.call(this, delta, options);
			try { tool._trackSave(promise, delta, label, new Error().stack); } catch {}
			return promise;
		};
		time._vibeSaveDiag = true;
		try {
			game.socket?.on("disconnect", reason => console.log(`${Manager.id} | Calendaria clock diag: socket DISCONNECTED (${reason})${this._diagSummary()}`));
			game.socket?.io?.on?.("reconnect", attempt => console.log(`${Manager.id} | Calendaria clock diag: socket reconnected (attempt ${attempt})${this._diagSummary()}`));
		} catch {}
		console.log(`${Manager.id} | Calendaria clock diag: save logging active (primary GM: ${this._isPrimaryGM()}, interval ${this._advanceIntervalSec()}s)`);
	}

	/** Who called `game.time.advance`: our label, else Calendaria / another module from the stack. */
	static _diagCaller(label, stack) {
		if (label) return label;
		const s = String(stack ?? "");
		if (s.includes("/modules/calendaria/")) return "Calendaria";
		const lines = s.split("\n").slice(1).filter(l => l.trim() && !l.includes("calendaria-combat-clock.js"));
		const m = lines[0]?.match(/\/(modules|systems)\/([^/]+)\//);
		if (m) return `${m[1] === "systems" ? "system" : "module"} ${m[2]}`;
		return lines[0]?.match(/\/scripts\/foundry\.mjs/) ? "Foundry core" : "unknown";
	}

	static _trackSave(promise, delta, label, stack) {
		const d = this._diag;
		const id = d.nextId++;
		const who = this._diagCaller(label, stack);
		const seconds = typeof delta === "number" ? delta : JSON.stringify(delta);
		const start = Date.now();
		const before = game.time.worldTime;
		const overlapping = [...d.inflight.values()].map(e => `#${e.id} ${e.who}`).join(", ") || "none";
		const entry = { id, who, seconds, start, settled: false };
		d.inflight.set(id, entry);
		if (who === "Calendaria") d.lastCalendariaStart = start;
		const tag = `save #${id} by ${who} (+${seconds}s)`;
		const timer = setTimeout(() => {
			if (entry.settled) return;
			entry.warned = true;
			console.log(`${Manager.id} | Calendaria clock diag: ${tag} STILL PENDING after ${Math.round(SAVE_PENDING_WARN_MS / 1000)}s (started ${new Date(start).toLocaleTimeString()}, other saves in flight at start: ${overlapping})`);
		}, SAVE_PENDING_WARN_MS);
		const finish = (ok, error) => {
			entry.settled = true;
			clearTimeout(timer);
			d.inflight.delete(id);
			if (who === "Calendaria") d.lastCalendariaEnd = Date.now();
			const ms = Date.now() - start;
			const took = ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`;
			const late = entry.warned ? " — settled LATE" : "";
			const result = ok ? "ok" : `FAILED (${error?.message ?? error})`;
			const overlapNote = overlapping === "none" ? "" : `, overlapped: ${overlapping}`;
			// Calendaria's direct mode (interval ≤ 1 s) saves every second: only log problems there.
			if (ok && !entry.warned && who === "Calendaria" && this._advanceIntervalSec() <= 1) return;
			console.log(`${Manager.id} | Calendaria clock diag: ${tag} ${result} in ${took}${late} (world ${before} → ${game.time.worldTime}${overlapNote})`);
		};
		Promise.resolve(promise).then(() => finish(true), error => finish(false, error));
	}

	/** One-line state for the watchdog / disconnect lines: in-flight saves and Calendaria's last save. */
	static _diagSummary() {
		if (!SAVE_DIAGNOSTICS) return "";
		const d = this._diag;
		const now = Date.now();
		const ago = t => (t ? `${Math.round((now - t) / 1000)}s ago` : "never");
		const inflight = [...d.inflight.values()].map(e => `#${e.id} ${e.who} ${Math.round((now - e.start) / 1000)}s`).join(", ") || "none";
		return ` [diag: in flight: ${inflight}; last Calendaria save started ${ago(d.lastCalendariaStart)}, finished ${ago(d.lastCalendariaEnd)}]`;
	}

	static _timeClock() {
		try { return globalThis.CALENDARIA?.managers?.TimeClock ?? null; }
		catch { return null; }
	}

	/**
	 * Re-emit Calendaria's native clockUpdate on its own socket channel so its
	 * own handler picks it up (same message start()/stop() sends; no dup logic).
	 * Flushes the GM's accumulated seconds FIRST (a plain game.time.advance,
	 * like the 60s commit and the 6s round advances): that commit is synced to
	 * every client via updateWorldTime and zeroes both sides' accumulators, so
	 * the broadcast starts everyone from the same value — not just the same
	 * running flag with up to ~60s of offset.
	 */
	static async _rebroadcastClockState() {
		if (!this._enabled) return;
		if (!game.modules.get("calendaria")?.active) return;
		if (!this._isPrimaryGM()) return;
		const tc = this._timeClock();
		if (!tc) return;
		try {
			const running = !!tc.running;
			// Timeout-guarded: a hanging save used to block this reply until the next heartbeat.
			if (running) await this._saveUnsaved(tc, "join flush");
			const ratio = typeof tc.increment === "number" ? tc.increment : 1;
			game.socket.emit("module.calendaria", { type: "clockUpdate", data: { running, ratio } });
		} catch (e) {
			console.warn(`${Manager.id} | clock resync broadcast failed`, e);
		}
	}

	static _requestClockState() {
		if (!this._enabled) return;
		if (!game.modules.get("calendaria")?.active) return;
		if (this._isPrimaryGM()) return;
		try {
			game.socket.emit(SOCKET_EVENT, { action: SOCKET_ACTION_CLOCK_REQUEST });
		} catch {}
	}

	static _onSocketMessage(data, senderId) {
		if (!data?.action) return;
		if (data.action === SOCKET_ACTION_CLOCK_REQUEST) {
			if (!this._isPrimaryGM()) return;
			this._rebroadcastClockState();
		} else if (data.action === SOCKET_ACTION_HEARTBEAT) {
			if (!game.users.get(senderId)?.isGM) return;
			this._onHeartbeat(data);
		} else if (data.action === SOCKET_ACTION_TIME_SYNC) {
			this._onTimeSyncRequest(data, senderId);
		}
	}
}
