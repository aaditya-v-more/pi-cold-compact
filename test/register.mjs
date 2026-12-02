// Points the Pi packages the extension imports at small stand-ins, so the tests run with plain Node and
// no installed dependencies: node --import ./test/register.mjs --test test/*.test.ts
import { registerHooks } from "node:module";

const stubs = {
	"@earendil-works/pi-ai": new URL("./stubs/pi-ai.mjs", import.meta.url).href,
	"@earendil-works/pi-coding-agent": new URL("./stubs/pi-coding-agent.mjs", import.meta.url).href,
	"@earendil-works/pi-tui": new URL("./stubs/pi-tui.mjs", import.meta.url).href,
};

registerHooks({
	resolve(specifier, context, next) {
		if (Object.hasOwn(stubs, specifier)) return { url: stubs[specifier], shortCircuit: true };
		return next(specifier, context);
	},
});
