import { Manager } from "../core/manager.js";

/**
 * Visible Detach / Attach button on every ApplicationV2 window.
 *
 * Core Foundry v14 can move any ApplicationV2 into its own browser window
 * (`detachWindow()` / `attachWindow()`, `foundry.applications.detached`), but
 * hides the controls in the window's ⋮ header menu. This tool:
 * - adds one title-bar button to every framed v2 window on its render
 *   (`renderApplicationV2` fires for every v2 app), placed right after the ⋮
 *   toggle so module buttons like the Party Hub gear stay next to close;
 * - removes core's own Detach / Attach entries from the ⋮ menu
 *   (`getHeaderControlsApplicationV2`), so the menu hides itself when nothing
 *   else is left in it;
 * - swaps the button between Detach and Attach. A detach/attach MOVES the
 *   element without re-rendering and fires no hook, so the base
 *   `_onDetach` / `_onAttach` (empty in core) are wrapped once.
 *
 * Only ApplicationV2 windows have native detach. v1 Applications (most system
 * sheets) get nothing.
 */
export class DetachButtonTool {
	static id = "detach-button";
	static category = "detach-button";
	static enabledDefault = true;

	static init() {
		if (!Manager.isEnabled(this.id)) return;
		const AppV2 = foundry.applications?.api?.ApplicationV2;
		if (!AppV2) return;

		Hooks.on("renderApplicationV2", (app) => this._ensureButton(app));
		Hooks.on("getHeaderControlsApplicationV2", (app, controls) => {
			for (let i = controls.length - 1; i >= 0; i--) {
				if (controls[i]?.action === "detach" || controls[i]?.action === "attach") controls.splice(i, 1);
			}
		});

		const proto = AppV2.prototype;
		for (const name of ["_onDetach", "_onAttach"]) {
			const original = proto[name];
			if (original?._vibeDetachButton) continue;
			const tool = this;
			const wrapped = function (...args) {
				const result = original?.apply(this, args);
				tool._sync(this);
				return result;
			};
			wrapped._vibeDetachButton = true;
			proto[name] = wrapped;
		}
	}

	/** Add the button once per window frame, then point it at the current state. */
	static _ensureButton(app) {
		try {
			const header = app.window?.header;
			if (!header) return; // frameless app (sidebar, hotbar, ...)
			if (!header.querySelector(".vibe-detach-btn")) {
				const doc = header.ownerDocument;
				const button = doc.createElement("button");
				button.type = "button";
				button.className = "header-control icon fa-solid vibe-detach-btn";
				button.addEventListener("click", (event) => {
					event.preventDefault();
					event.stopPropagation();
					if (app._canAttach?.()) app.attachWindow();
					else if (app._canDetach?.()) app.detachWindow();
				});
				const toggle = app.window.controls ?? header.querySelector('[data-action="toggleControls"]');
				if (toggle?.parentElement === header) toggle.after(button);
				else header.insertBefore(button, app.window.close ?? null);
			}
			this._sync(app);
		} catch (err) {
			console.error(`${Manager.id} | detach-button: could not add the button`, err);
		}
	}

	/** Detach or Attach, whichever applies now; hidden when neither does. */
	static _sync(app) {
		const button = app.window?.header?.querySelector(".vibe-detach-btn");
		if (!button) return;
		const attach = !!app._canAttach?.();
		const detach = !attach && !!app._canDetach?.();
		const label = game.i18n.localize(attach ? "APPLICATION.ACTIONS.Attach" : "APPLICATION.ACTIONS.Detach");
		button.classList.toggle("fa-arrow-down-to-square", attach);
		button.classList.toggle("fa-arrow-up-right-from-square", !attach);
		button.dataset.tooltip = label;
		button.setAttribute("aria-label", label);
		button.hidden = !attach && !detach;
	}
}
