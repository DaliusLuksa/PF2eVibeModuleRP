import { Manager } from "../core/manager.js";

const MODULE = "fvtt-perf-optim";
const CACHED_ID = `${MODULE}.custom-render-scale`;
const EMPTY = Symbol("empty");

/**
 * Prime Performance (`fvtt-perf-optim`) replaces the `resolution` of the lighting
 * render textures with a getter that calls `game.settings.get(MODULE, "custom-render-scale")`
 * on EVERY read - many times per frame. In Foundry v14 a client-scope `get` reads
 * localStorage, JSON-parses it and constructs a full `Setting` document each time,
 * which a Firefox profile showed as ~16% of the canvas render loop.
 *
 * This caches that one setting value. The cache is dropped whenever core fires
 * `clientSettingChanged` for it (fired by every client-setting write that changes
 * the value, including Prime Performance's own render-scale menu) or another tab
 * of the same origin writes it to localStorage. Every other setting is untouched.
 */
export class PerfOptimSettingCacheTool {
	static id = "perf-optim-setting-cache";
	static category = "fixes";
	static enabledDefault = true;

	static _cached = EMPTY;

	static init() {
		if ( !game.modules.get(MODULE)?.active ) return;
		// "setup" runs before the canvas is drawn and after world settings are loaded.
		Hooks.once("setup", () => {
			try {
				if ( !Manager.isEnabled(this.id) ) return;
				this._install();
			} catch (err) {
				console.error(`${Manager.id} | perf-optim-setting-cache failed to install`, err);
			}
		});
	}

	static _install() {
		const settings = game.settings;
		const proto = Object.getPrototypeOf(settings);
		const original = proto.get;
		const tool = this;
		proto.get = function (namespace, key, options) {
			if ( namespace === MODULE && key === "custom-render-scale" && !options?.document ) {
				if ( tool._cached === EMPTY ) tool._cached = original.call(this, namespace, key, options);
				return tool._cached;
			}
			return original.call(this, namespace, key, options);
		};
		const clear = () => { this._cached = EMPTY; };
		Hooks.on("clientSettingChanged", (id) => { if ( id === CACHED_ID ) clear(); });
		window.addEventListener("storage", (event) => {
			if ( event.key === CACHED_ID || event.key === null ) clear();
		});
		console.log(`${Manager.id} | Prime Performance render-scale setting is now cached`);
	}
}
