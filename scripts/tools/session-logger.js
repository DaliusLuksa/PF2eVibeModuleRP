import { Manager } from "../core/manager.js";

/** Root folder under the server's Data directory. */
const ROOT_DIR = "vibe-logs";
/** How often the log is saved and a performance sample is written. */
const SAVE_INTERVAL_MS = 60_000;
/** A part file is re-uploaded each save until it reaches this size, then a new part starts. */
const PART_MAX_CHARS = 256 * 1024;
/** Hard cap for text not saved yet (e.g. uploads keep failing): oldest lines are dropped. */
const PENDING_MAX_CHARS = 2 * 1024 * 1024;
/** One captured line is cut off after this many characters. */
const LINE_MAX_CHARS = 8000;
/** Event-loop lag probe interval. */
const LAG_PROBE_MS = 1000;
/** Stack frames kept for warnings and errors. */
const CALLER_FRAMES = 8;
const LEVELS = ["log", "info", "warn", "error", "debug", "trace"];

/**
 * GM session logger.
 *
 * On the GM's client (role Gamemaster only) every console message, uncaught
 * error, unhandled promise rejection and console-less notification is copied
 * into a text log; once a minute a performance sample is added and the log is
 * uploaded to `Data/vibe-logs/<world id>/<session start>_GM_partNNN.txt` on
 * the server (the host's PC). The current part is re-uploaded (overwritten)
 * each minute until it reaches PART_MAX_CHARS, then a new part starts and the
 * old text is dropped from memory, so cost stays flat over long sessions.
 * Logged objects are reduced to short summaries right away; no reference to
 * them is kept.
 */
export class SessionLoggerTool {
	static id = "session-logger";
	static category = "session-logger";
	static enabledDefault = true;

	static _installed = false;
	static _orig = {};
	static _part = 1;
	static _saved = "";      // text of the current part already uploaded
	static _pending = [];    // lines not uploaded yet
	static _pendingChars = 0;
	static _dropped = 0;
	static _last = null;     // {text, count} for repeat collapsing
	static _busy = false;
	static _dirReady = false;
	static _sessionStamp = "";
	static _startedAt = 0;
	// Lag is only counted for ticks while the tab is visible (browsers slow down
	// timers in background tabs, which would look like lag). ticks/hidden/focused
	// count every tick of the minute for the hiddenPct / focusPct numbers.
	static _lag = { max: 0, sum: 0, n: 0, expected: 0, ticks: 0, hidden: 0, focused: 0, wasVisible: true };

	static init() {
		try {
			if (!Manager.isEnabled(this.id) || !this._isGamemaster()) return;
		} catch {
			return;
		}
		this._install();
	}

	static ready() {
		if (!this._installed) return;
		if (!this._isGamemaster()) return this._uninstall();
		this._wrapNotifications();
		Hooks.on("canvasReady", (canvas) => this._push("info", `[EVENT] Scene ready: "${canvas?.scene?.name}" (${canvas?.scene?.id})`));
		this._push("info", this._header());
		// The first scene is usually drawn before `ready`, so its canvasReady was missed.
		if (canvas?.ready && canvas.scene) this._push("info", `[EVENT] Scene ready: "${canvas.scene.name}" (${canvas.scene.id})`);
		this._startLagProbe();
		this._timer = setInterval(() => this._tick(), SAVE_INTERVAL_MS);
		window.addEventListener("pagehide", () => this._beaconSave());
		// First save soon after load so the file exists right away.
		setTimeout(() => this._tick(), 5000);
	}

	/* ---------------------------------------------------------------- */
	/*  Setup                                                           */
	/* ---------------------------------------------------------------- */

	static _isGamemaster() {
		const role = game.user?.role ?? game.data?.users?.find((u) => u._id === game.userId)?.role;
		return role === (CONST.USER_ROLES?.GAMEMASTER ?? 4);
	}

	static _install() {
		if (this._installed) return;
		this._installed = true;
		this._startedAt = Date.now();
		this._sessionStamp = this._stamp(new Date(), true);
		for (const level of LEVELS) {
			const orig = console[level];
			if (typeof orig !== "function") continue;
			this._orig[level] = orig;
			const tool = this;
			console[level] = function (...args) {
				try {
					tool._capture(level, args);
				} catch { /* never break logging */ }
				return orig.apply(this, args);
			};
		}
		this._onError = (event) => {
			try {
				const where = event.filename ? ` (${event.filename}:${event.lineno}:${event.colno})` : "";
				this._push("error", `[UNCAUGHT] ${this._fmt(event.error ?? event.message)}${where}`);
			} catch { /* ignore */ }
		};
		this._onRejection = (event) => {
			try {
				this._push("error", `[UNHANDLED REJECTION] ${this._fmt(event.reason)}`);
			} catch { /* ignore */ }
		};
		window.addEventListener("error", this._onError);
		window.addEventListener("unhandledrejection", this._onRejection);
	}

	static _uninstall() {
		for (const [level, orig] of Object.entries(this._orig)) console[level] = orig;
		window.removeEventListener("error", this._onError);
		window.removeEventListener("unhandledrejection", this._onRejection);
		this._installed = false;
		this._pending = [];
		this._pendingChars = 0;
	}

	/** Notifications shown with `console: false` never reach the console; record them too. */
	static _wrapNotifications() {
		const n = ui.notifications;
		if (!n || typeof n.notify !== "function") return;
		const orig = n.notify.bind(n);
		n.notify = (message, type = "info", options = {}) => {
			try {
				if (options?.console === false) {
					let text = this._fmt(message);
					if (typeof message === "string" && (options.localize || options.format)) {
						text = options.format ? game.i18n.format(message, options.format) : game.i18n.localize(message);
					}
					this._push(type === "error" ? "error" : type === "warning" ? "warn" : "info", `[NOTIFICATION] ${text}`);
				}
			} catch { /* ignore */ }
			return orig(message, type, options);
		};
	}

	static _header() {
		const mods = [...(game.modules ?? [])].filter((m) => m.active).map((m) => `${m.id}@${m.version}`).sort();
		return [
			"===== VibeModuleRP session log =====",
			`World: ${game.world?.title} (${game.world?.id})`,
			`User: ${game.user?.name} (${game.user?.id})`,
			`Foundry: ${game.version}  System: ${game.system?.id}@${game.system?.version}`,
			`Browser: ${navigator.userAgent}`,
			`Graphics: ${this._graphicsInfo()}`,
			`Load time: ${(performance.now() / 1000).toFixed(1)} s from page open to ready`,
			`Active modules (${mods.length}): ${mods.join(", ")}`,
			"===================================="
		].join("\n");
	}

	/**
	 * GPU the canvas really runs on, read once from the existing canvas WebGL context
	 * (no new context). Same method as Foundry's Support Details: Firefox only gives
	 * gl.RENDERER (the debug extension is deprecated there), others the unmasked name.
	 */
	static _graphicsInfo() {
		let mode = "?";
		try {
			const value = game.settings.get("core", "performanceMode");
			mode = Object.entries(CONST.CANVAS_PERFORMANCE_MODES ?? {}).find(([, v]) => v === value)?.[0] ?? String(value);
		} catch { /* ignore */ }
		try {
			const gl = canvas?.app?.renderer?.gl;
			if (!gl) return `n/a (no canvas WebGL context)  performanceMode=${mode}`;
			const ext = /Firefox\//.test(navigator.userAgent) ? null : gl.getExtension("WEBGL_debug_renderer_info");
			const renderer = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
			const vendor = ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR);
			const software = /llvmpipe|softpipe|swiftshader|software|basic render/i.test(`${renderer} ${vendor}`);
			const flag = software ? "  !! SOFTWARE RENDERING (no GPU acceleration)" : "";
			return `${renderer} | ${vendor} | ${gl.getParameter(gl.VERSION)}  performanceMode=${mode}${flag}`;
		} catch (err) {
			return `n/a (${err?.message ?? err})  performanceMode=${mode}`;
		}
	}

	/* ---------------------------------------------------------------- */
	/*  Capture                                                         */
	/* ---------------------------------------------------------------- */

	static _capture(level, args) {
		const text = this._fmtArgs(args);
		// Our own upload logs "Saved ..." via console.info; never record it (it would
		// make every minute look dirty and upload forever).
		if (level === "info" && text.includes(`${ROOT_DIR}/`)) return;
		// Same message again (spam) collapses into a "repeated" line; skip the stack walk for it.
		const last = this._last;
		if (last && last.level === level && last.text === text) {
			last.count++;
			return;
		}
		let suffix = "";
		if (level === "warn" || level === "error" || level === "trace") {
			const frames = this._callerFrames();
			if (frames.length) suffix = frames.map((f) => `\n    at ${f}`).join("");
		}
		this._push(level, text, suffix);
	}

	/** `text` is the repeat-comparison key; `suffix` (caller info) is only written. */
	static _push(level, text, suffix = "") {
		if (!this._installed) return;
		const last = this._last;
		if (last && last.level === level && last.text === text) {
			last.count++;
			return;
		}
		this._flushRepeat();
		this._last = { level, text, count: 0 };
		let line = text + suffix;
		if (line.length > LINE_MAX_CHARS) line = `${line.slice(0, LINE_MAX_CHARS)} …[cut ${line.length - LINE_MAX_CHARS} chars]`;
		this._append(`[${this._stamp(new Date())}] [${level.toUpperCase()}] ${line}`);
	}

	static _flushRepeat() {
		const last = this._last;
		if (last?.count) this._append(`[${this._stamp(new Date())}] [${last.level.toUpperCase()}] (previous line repeated ${last.count} more time${last.count === 1 ? "" : "s"})`);
		if (last) last.count = 0;
	}

	static _append(line) {
		this._pending.push(line);
		this._pendingChars += line.length + 1;
		while (this._pendingChars > PENDING_MAX_CHARS && this._pending.length > 1) {
			this._pendingChars -= this._pending.shift().length + 1;
			this._dropped++;
		}
	}

	/**
	 * The first CALLER_FRAMES stack frames outside this file (who called
	 * console.warn/error, and who called them). One frame was not enough to find
	 * the source of e.g. pf2e's "Failed to parse damage formula".
	 */
	static _callerFrames() {
		const stack = new Error().stack?.split("\n") ?? [];
		const frames = [];
		for (const frame of stack.slice(1)) {
			const f = frame.trim();
			if (!f || f.includes("session-logger.js") || f === "Error") continue;
			frames.push(f.replace(/^at\s+/, ""));
			if (frames.length >= CALLER_FRAMES) break;
		}
		return frames;
	}

	static _fmtArgs(args) {
		const list = [...args];
		// Handle console format strings (%c styles are dropped, %s/%d/%i/%f/%o/%O substituted).
		if (typeof list[0] === "string" && /%[csdifoO]/.test(list[0])) {
			let rest = list.slice(1);
			const head = list[0].replace(/%([csdifoO])/g, (m, t) => {
				if (!rest.length) return m;
				const value = rest.shift();
				return t === "c" ? "" : this._fmt(value);
			});
			return [head, ...rest.map((a) => this._fmt(a))].join(" ");
		}
		return list.map((a) => this._fmt(a)).join(" ");
	}

	/** Short, cheap summary of any value. Never keeps a reference to it. */
	static _fmt(value, depth = 0) {
		if (value === null) return "null";
		const type = typeof value;
		if (type === "string") return value;
		if (type === "number" || type === "boolean" || type === "bigint") return String(value);
		if (type === "undefined") return "undefined";
		if (type === "symbol") return value.toString();
		if (type === "function") return `[function ${value.name || "anonymous"}]`;
		try {
			if (value instanceof Error) {
				const stack = value.stack ?? "";
				const head = `${value.name}: ${value.message}`;
				return stack.includes(value.message) ? stack : `${head}\n${stack}`;
			}
			if (typeof Event !== "undefined" && value instanceof Event) return `[${value.constructor?.name ?? "Event"} ${value.type}]`;
			if (typeof Element !== "undefined" && value instanceof Element) {
				const id = value.id ? `#${value.id}` : "";
				const cls = typeof value.className === "string" && value.className ? `.${value.className.trim().split(/\s+/).slice(0, 3).join(".")}` : "";
				return `<${value.tagName.toLowerCase()}${id}${cls}>`;
			}
			if (value.documentName && typeof value.documentName === "string") {
				const name = value.name ? ` "${value.name}"` : "";
				return `[${value.documentName}${name} ${value.uuid ?? value.id ?? ""}]`;
			}
			if (Array.isArray(value)) {
				if (depth >= 1) return `Array(${value.length})`;
				const items = value.slice(0, 10).map((v) => this._fmt(v, depth + 1));
				return `[${items.join(", ")}${value.length > 10 ? `, …${value.length - 10} more` : ""}]`;
			}
			if (value instanceof Map || value instanceof Set) return `${value.constructor.name}(${value.size})`;
			const ctor = value.constructor?.name;
			if (depth >= 1) return ctor && ctor !== "Object" ? `[${ctor}]` : "{…}";
			const keys = Object.keys(value);
			const parts = keys.slice(0, 12).map((k) => `${k}: ${this._fmt(value[k], depth + 1)}`);
			const more = keys.length > 12 ? `, …${keys.length - 12} more` : "";
			return `${ctor && ctor !== "Object" ? `${ctor} ` : ""}{${parts.join(", ")}${more}}`;
		} catch {
			return "[unreadable value]";
		}
	}

	/* ---------------------------------------------------------------- */
	/*  Performance samples                                             */
	/* ---------------------------------------------------------------- */

	/** Event-loop lag = how late a 1 s timer fires. Works in every browser. */
	static _startLagProbe() {
		this._lag.expected = performance.now() + LAG_PROBE_MS;
		this._lag.wasVisible = document.visibilityState === "visible";
		this._lagTimer = setInterval(() => {
			const now = performance.now();
			const lag = Math.max(0, now - this._lag.expected);
			this._lag.expected = now + LAG_PROBE_MS;
			const visible = document.visibilityState === "visible";
			this._lag.ticks++;
			if (!visible) this._lag.hidden++;
			if (document.hasFocus?.()) this._lag.focused++;
			// Only a second that started AND ended with the tab visible is real lag.
			if (visible && this._lag.wasVisible) {
				this._lag.max = Math.max(this._lag.max, lag);
				this._lag.sum += lag;
				this._lag.n++;
			}
			this._lag.wasVisible = visible;
		}, LAG_PROBE_MS);
	}

	static _sample() {
		const parts = [];
		const safe = (label, fn) => {
			try {
				const v = fn();
				if (v !== undefined && v !== null) parts.push(`${label}=${v}`);
			} catch { /* skip */ }
		};
		safe("uptime", () => `${Math.round((Date.now() - this._startedAt) / 60000)}min`);
		safe("heapMB", () => {
			const m = performance.memory;
			return m ? `${(m.usedJSHeapSize / 1048576).toFixed(1)}/${(m.jsHeapSizeLimit / 1048576).toFixed(0)}` : "n/a";
		});
		safe("fps", () => (canvas?.ready ? Math.round(canvas.app?.ticker?.FPS ?? 0) : "no-canvas"));
		safe("tab", () => `${document.visibilityState}${document.hasFocus?.() ? "+focused" : ""}`);
		safe("hiddenPct", () => (this._lag.ticks ? Math.round((this._lag.hidden / this._lag.ticks) * 100) : 0));
		safe("focusPct", () => (this._lag.ticks ? Math.round((this._lag.focused / this._lag.ticks) * 100) : 0));
		safe("lagAvgMs", () => (this._lag.n ? Math.round(this._lag.sum / this._lag.n) : "hidden"));
		safe("lagMaxMs", () => (this._lag.n ? Math.round(this._lag.max) : "hidden"));
		safe("domNodes", () => document.getElementsByTagName("*").length);
		safe("chatMsgs", () => game.messages?.size);
		safe("chatRendered", () => document.querySelectorAll("#chat .chat-message, #chat-log .chat-message").length);
		safe("windows", () => (foundry.applications?.instances?.size ?? 0) + Object.keys(ui.windows ?? {}).length);
		safe("hooks", () => {
			const events = Hooks.events ?? {};
			let total = 0;
			for (const name of Object.getOwnPropertyNames(events)) total += events[name]?.length ?? 0;
			return total;
		});
		safe("textures", () => (globalThis.PIXI?.utils?.TextureCache ? Object.keys(PIXI.utils.TextureCache).length : undefined));
		safe("tokens", () => (canvas?.ready ? canvas.tokens?.placeables?.length : undefined));
		safe("scene", () => (canvas?.scene ? `"${canvas.scene.name}"` : undefined));
		safe("combat", () => (game.combat?.started ? `round ${game.combat.round}` : "none"));
		safe("users", () => game.users?.filter((u) => u.active).length);
		this._lag.max = 0;
		this._lag.sum = 0;
		this._lag.n = 0;
		this._lag.ticks = 0;
		this._lag.hidden = 0;
		this._lag.focused = 0;
		return `[PERF] ${parts.join(" ")}`;
	}

	/* ---------------------------------------------------------------- */
	/*  Saving                                                          */
	/* ---------------------------------------------------------------- */

	static async _tick() {
		if (!this._installed || this._busy) return;
		this._busy = true;
		try {
			this._push("info", this._sample());
			this._flushRepeat();
			await this._save();
		} catch (error) {
			this._orig.warn?.call(console, `${Manager.id} | session log save failed`, error);
		} finally {
			this._busy = false;
		}
	}

	static _dir() {
		return `${ROOT_DIR}/${game.world?.id ?? "world"}`;
	}

	static _fileName() {
		return `${this._sessionStamp}_GM_part${String(this._part).padStart(3, "0")}.txt`;
	}

	/** Takes everything pending into the current part's text (handles the dropped-lines marker). */
	static _takePending() {
		if (!this._pending.length && !this._dropped) return "";
		let text = "";
		if (this._dropped) {
			text += `[${this._stamp(new Date())}] [WARN] ${this._dropped} log line(s) were dropped (log saving fell behind)\n`;
			this._dropped = 0;
		}
		text += `${this._pending.join("\n")}\n`;
		this._pending = [];
		this._pendingChars = 0;
		return text;
	}

	static async _ensureDir() {
		if (this._dirReady) return;
		const FP = foundry.applications.apps.FilePicker.implementation;
		for (const dir of [ROOT_DIR, this._dir()]) {
			try {
				await FP.createDirectory("data", dir);
			} catch { /* already exists */ }
		}
		this._dirReady = true;
	}

	static async _save() {
		const fresh = this._takePending();
		if (!fresh) return;
		const content = this._saved + fresh;
		await this._ensureDir();
		const FP = foundry.applications.apps.FilePicker.implementation;
		const file = new File([content], this._fileName(), { type: "text/plain" });
		let ok = false;
		try {
			const result = await FP.upload("data", this._dir(), file, {}, { notify: false });
			ok = !!result?.path;
		} catch { /* handled below */ }
		if (!ok) {
			// Keep the text and try again next minute.
			this._pending.unshift(fresh.replace(/\n$/, ""));
			this._pendingChars += fresh.length;
			this._dirReady = false;
			return;
		}
		if (content.length >= PART_MAX_CHARS) {
			this._part++;
			this._saved = "";
		} else {
			this._saved = content;
		}
	}

	/** Best-effort last save when the tab closes (async uploads would be cut off). */
	static _beaconSave() {
		try {
			if (!this._installed) return;
			this._flushRepeat();
			const fresh = this._takePending();
			if (!fresh || typeof navigator.sendBeacon !== "function") return;
			const FP = foundry.applications.apps.FilePicker.implementation;
			const fd = new FormData();
			fd.set("source", "data");
			fd.set("target", this._dir());
			fd.set("upload", new File([this._saved + fresh], this._fileName(), { type: "text/plain" }));
			navigator.sendBeacon(FP.uploadURL, fd);
		} catch { /* nothing we can do */ }
	}

	static _stamp(date, forFile = false) {
		const p = (n, l = 2) => String(n).padStart(l, "0");
		const d = `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}`;
		const t = forFile
			? `${p(date.getHours())}-${p(date.getMinutes())}-${p(date.getSeconds())}`
			: `${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}.${p(date.getMilliseconds(), 3)}`;
		return forFile ? `${d}_${t}` : `${d} ${t}`;
	}
}
