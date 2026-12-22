import { defineRule } from "@oxlint/plugins";

import type { ESTree } from "@oxlint/plugins";

/**
 * Disallow direct `console.*` use.
 *
 * Engine code must log through `engine/logger.ts` (`createLogger`): only that
 * path attaches a level, a component tag, and a timestamp, redacts credentials,
 * and persists the JSONL audit trail that `logs/engine.log` and every offline
 * investigation read. A raw `console.log` reaches stdout with none of that.
 *
 * Scoped by `.oxlintrc.json` overrides to `engine/**`: CLI commands print
 * user-facing text on stdout by design and are out of scope.
 *
 * Exempt with a named reason (`// oxlint-disable-next-line
 * anti-slop/no-console -- <why>`) only where the console itself is the subject
 * — the logger's own stdout sink, a bootstrap guard that runs before logging
 * exists, or a module that deliberately patches the console.
 */
export const noConsoleRule = defineRule({
	meta: {
		type: "problem",
		docs: {
			description:
				"Disallow console.* calls; route logging through the engine logger so level, component, redaction and the audit trail apply.",
		},
		messages: {
			noConsole:
				"Raw `console` output skips the logger's level, component tag, secret redaction and audit trail. Use `createLogger(component)` from engine/logger.ts instead.",
		},
	},
	createOnce(context) {
		const report = (node: ESTree.Node): void => {
			context.report({ node, messageId: "noConsole" });
		};
		/** `console.<member>` — calls, reads and assignments all reach stdout. */
		const isConsoleMember = (node: ESTree.Node): node is ESTree.MemberExpression =>
			node.type === "MemberExpression" &&
			node.object.type === "Identifier" &&
			node.object.name === "console";
		/** `console.warn.bind(console)` passes the global itself as a value. */
		const isConsoleArgument = (node: ESTree.Node): boolean =>
			node.type === "Identifier" && node.name === "console";
		return {
			MemberExpression(node) {
				if (isConsoleMember(node)) report(node);
			},
			CallExpression(node) {
				for (const argument of node.arguments) {
					if (isConsoleArgument(argument)) report(argument);
				}
			},
		};
	},
});
