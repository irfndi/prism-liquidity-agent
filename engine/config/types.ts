import type { AppConfigCore } from "./types-core.js";
import type { AppConfigRuntime } from "./types-runtime.js";
import type { AppConfigStrategy } from "./types-strategy.js";

export interface AppConfig extends AppConfigCore, AppConfigRuntime, AppConfigStrategy {}
