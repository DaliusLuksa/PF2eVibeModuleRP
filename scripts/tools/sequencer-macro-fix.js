import { Manager } from "../core/manager.js";

/**
 * Sequencer compendium macros vs Foundry v14 macro approval.
 *
 * Sequencer's `Sequence#macro("Compendium.<scope>.<pack>.<name>")` (used by
 * Automated Animations' macro option, e.g. PF2e Animations' "Concealed"
 * TokenMagic filter) loads the compendium macro and runs a LOOSE COPY of it:
 * `new Macro(macroData)` (`sequencer/dist/sequencer.js` ~32501). Foundry v14's
 * `Macro#isApproved` only trusts package-compendium macros while they are IN
 * the compendium; the copy is not, its author (`xpf2eanimationsx` for every
 * PF2e Animations macro) is no user of the world and it has no approver, so
 * `execute()` refuses with "Macro X must be approved by a Gamemaster" for
 * every user - the GM included - and the macro never runs.
 *
 * Fix: for `Compendium.` strings that point at a Macro pack owned by a module
 * or system, run the compendium document itself (`doc.execute(scope)`), which
 * Foundry trusts as package-authored. Same lookup (by name, or by id for
 * `...Macro.<id>`), same scope argument and the same awaited section timing
 * as Sequencer. Everything else (world macros, Macro instances, world packs,
 * bad input) goes to Sequencer's original method untouched.
 */
export class SequencerMacroFixTool {
	static id = "sequencer-macro-fix";
	static category = "fixes";
	static enabledDefault = true;

	static ready() {
		this._patch();
	}

	static _patch() {
		const proto = globalThis.Sequence?.prototype;
		if (typeof proto?.macro !== "function") return;
		if (proto.macro._vibeMacroFix) return;

		const tool = this;
		const original = proto.macro;
		const wrapped = function (inMacro, ...args) {
			const target = tool._resolveTarget(inMacro, args);
			if (!target) return original.call(this, inMacro, ...args);
			const sequence = this;
			this.thenDo(async () => {
				const doc = await tool._loadMacro(target);
				if (!doc) {
					if (sequence.softFail) return;
					throw new Error(`${Manager.id} | Sequencer macro - Macro '${target.lookup}' was not found in compendium '${target.pack.collection}'`);
				}
				await doc.execute(target.scope);
			});
			return this;
		};
		wrapped._vibeMacroFix = true;
		proto.macro = wrapped;
		console.log(`${Manager.id} | sequencer-macro-fix: Sequence#macro patched (compendium macros run in place)`);
	}

	/**
	 * Decide whether a `Sequence#macro` call is ours to handle.
	 * @returns {{pack, byId: boolean, lookup: string, scope: object}|null}
	 */
	static _resolveTarget(inMacro, args) {
		if (!Manager.isEnabled(this.id)) return null;
		if (typeof inMacro !== "string" || !inMacro.startsWith("Compendium.")) return null;
		const parts = inMacro.split(".");
		const pack = game.packs.get(`${parts[1]}.${parts[2]}`);
		if (!pack || pack.documentName !== "Macro") return null;
		// World packs get no package trust anyway - keep Sequencer's behavior.
		if (!pack.metadata?.packageType || pack.metadata.packageType === "world") return null;
		const byId = parts[3] === "Macro";
		const lookup = byId ? parts[4] : parts[3];
		if (!lookup) return null;
		const scope = args.length ? args[0] : {};
		// Let Sequencer raise its own error for a non-object scope.
		if (!scope || typeof scope !== "object") return null;
		return { pack, byId, lookup, scope };
	}

	static async _loadMacro({ pack, byId, lookup }) {
		const index = await pack.getIndex();
		const entry = index.find((i) => (byId ? i._id === lookup : i.name === lookup));
		return entry ? pack.getDocument(entry._id) : null;
	}
}
