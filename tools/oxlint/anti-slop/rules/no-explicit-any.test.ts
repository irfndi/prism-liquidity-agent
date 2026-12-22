import { RuleTester } from "oxlint/plugins-dev";

import { noExplicitAnyRule } from "./no-explicit-any.ts";

const tester = new RuleTester({ languageOptions: { parserOptions: { lang: "ts" } } });
const error = { messageId: "explicitAny" };

tester.run("anti-slop/no-explicit-any", noExplicitAnyRule, {
	valid: [
		"const value: unknown = JSON.parse(text);",
		"function parse(input: unknown): string { return String(input); }",
		"type Row = { readonly id: string; readonly amount: number };",
		"const rows: ReadonlyArray<Row> = [];",
		"function first<T>(items: ReadonlyArray<T>): T | undefined { return items[0]; }",
		"const handler: (...args: readonly unknown[]) => void = () => undefined;",
		// The identifier is the word `any`, not the type keyword.
		"const anything = 1; const always = 2;",
		"const label = 'any';",
		"const cast = value as never;",
	],
	invalid: [
		{ code: "function trust(input: any): void { use(input); }", errors: [error] },
		{ code: "const value: any = read();", errors: [error] },
		{ code: "type Row = { readonly amount: any };", errors: [error] },
		{ code: "type Rows = ReadonlyArray<any>;", errors: [error] },
		{ code: "const cast = value as any;", errors: [error] },
		{ code: "const cast = <any>value;", errors: [error] },
		{ code: "function pair(left: string, right: any): void { use(left, right); }", errors: [error] },
		{ code: "function both(first: any, second: any): void { use(first, second); }", errors: [error, error] },
		{
			code: "class Store { private readonly rows: any[] = []; }",
			errors: [error],
		},
	],
});
