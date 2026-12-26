import { RuleTester } from "oxlint/plugins-dev";

import { noConsoleRule } from "./no-console.ts";

const tester = new RuleTester({ languageOptions: { parserOptions: { lang: "ts" } } });
const error = { messageId: "noConsole" };

tester.run("anti-slop/no-console", noConsoleRule, {
  valid: [
    "const logger = createLogger('cycle'); logger.info('cycle started', { cycleId });",
    "logger.warn(`min-ticket skips ${address}`);",
    "const levels = { log: 1, warn: 2 }; levels.log;",
    // A property that merely shares the name is not the global console.
    "process.stdout.write('hello\\n');",
    "const sink = { console: 1 }; sink.console;",
    "const console = { log: (value: string): void => value }; console.log('local');",
    "const console = { warn: (_value: string): void => undefined }; const fn = console.warn.bind(console);",
    "function use(value: string): void {}",
  ],
  invalid: [
    { code: "console.log('cycle started');", errors: [error] },
    { code: "console.warn(`skipping ${address}`);", errors: [error] },
    { code: "console.error('fatal', err);", errors: [error] },
    { code: "console.info('claimed');", errors: [error] },
    { code: "console.debug('detail');", errors: [error] },
    { code: "console.log('a'); console.warn('b');", errors: [error, error] },
    // Patching the console is still console use; a named exemption must say why.
    { code: "console.warn = (...args: unknown[]): void => undefined;", errors: [error] },
    { code: "const original = console.warn.bind(console);", errors: [error, error] },
    { code: "const write = console.log;", errors: [error] },
  ],
});
