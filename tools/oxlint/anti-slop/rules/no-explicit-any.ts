import { defineRule } from "@oxlint/plugins";

/**
 * Disallow the explicit `any` type.
 *
 * `any` switches the checker off for every value that touches it, so a single
 * annotation silently removes protection from everything downstream of it —
 * exactly the failure mode the rest of the anti-slop set exists to prevent.
 * The honest replacements are a real domain type, `unknown` parsed at the I/O
 * boundary, or a Schema decode; a cast that re-widens to `any` is the same gap
 * spelled differently.
 */
export const noExplicitAnyRule = defineRule({
	meta: {
		type: "problem",
		docs: {
			description:
				"Disallow the explicit any type; model the value as a real type, or as unknown narrowed at its I/O boundary.",
		},
		messages: {
			explicitAny:
				"`any` disables type checking for every value that flows through it. Use a named domain type, or `unknown` parsed/decoded once at the boundary where the value enters the program.",
		},
	},
	createOnce(context) {
		return {
			TSAnyKeyword(node) {
				context.report({ node, messageId: "explicitAny" });
			},
		};
	},
});
