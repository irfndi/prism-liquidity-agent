/**
 * Envelope contract descriptor types shared by the harness contract catalogs.
 *
 * This is a leaf module: it must stay free of imports from
 * `harness-contracts.ts` / `companion-http-contracts.ts` so those catalogs can
 * depend on the descriptors without a static import cycle
 * (`check:boundaries` counts type-only imports).
 */

export type EnvelopeFieldType = "string" | "number" | "boolean" | "object" | "array" | "null";

export interface EnvelopeFieldContract {
  readonly type: EnvelopeFieldType;
  readonly nullable?: boolean | undefined;
  readonly optional?: boolean | undefined;
  readonly literal?: string | number | boolean | null | undefined;
  /** Allowed string values (validated for string fields). */
  readonly enum?: ReadonlyArray<string> | undefined;
  /** Inclusive numeric bounds (validated for number fields). */
  readonly minimum?: number | undefined;
  readonly maximum?: number | undefined;
  /** Require an integer value (counts). */
  readonly integer?: boolean | undefined;
  readonly fields?: Readonly<Record<string, EnvelopeFieldContract>> | undefined;
  readonly items?: EnvelopeFieldContract | undefined;
  /** Contract for values of a free-form object (record keys are not fixed). */
  readonly additionalProperties?: EnvelopeFieldContract | undefined;
}

export interface HarnessEnvelopeContract {
  readonly name: string;
  readonly fields: Readonly<Record<string, EnvelopeFieldContract>>;
  /** When set, the envelope's top-level `schemaVersion` must equal this value. */
  readonly schemaVersion?: number | undefined;
  readonly forbidFields?: ReadonlyArray<string> | undefined;
}
