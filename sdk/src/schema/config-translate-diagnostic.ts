import { Schema } from "effect";
import { LandofileLayer } from "./landofile-reference.ts";

const metadata = (identifier: string, description: string) => ({
  identifier,
  title: identifier,
  description,
});

// ==== Source identity and diagnostics (independent of authoring schemas)
export const ConfigTranslateSourceId = Schema.String.pipe(
  Schema.check(Schema.isMinLength(1)),
  Schema.brand("ConfigTranslateSourceId"),
).annotate(
  metadata("ConfigTranslateSourceId", "Core-assigned document or synthetic recipe source identity."),
);

export const ConfigTranslateDiagnosticKind = Schema.Literals([
  "generated",
  "dropped",
  "rewritten",
  "unsupported",
  "non-portable",
  "needs-review",
]).annotate(metadata("ConfigTranslateDiagnosticKind", "Translation diagnostic classification."));

const Position = Schema.Struct({
  line: Schema.Int.annotate({ description: "Source line number." }),
  column: Schema.Int.annotate({ description: "Source column number." }),
}).annotate(metadata("ConfigTranslatePosition", "Source position for diagnostic ordering."));

export const ConfigTranslateSpan = Schema.Struct({
  start: Position.annotate({ description: "Start of the source span." }),
  end: Schema.optionalKey(Position.annotate({ description: "Optional end of the source span." })),
}).annotate(metadata("ConfigTranslateSpan", "Diagnostic source span."));

const PhpExtensions = Schema.Struct({
  _tag: Schema.Literal("PhpExtensions"),
  service: Schema.String,
  phpVersion: Schema.String,
  configured: Schema.Array(Schema.String).annotate({
    description: "Legacy cohort names certainly selected.",
  }),
  missing: Schema.Array(Schema.String).annotate({
    description: "Installable legacy extensions certainly absent.",
  }),
  uncertain: Schema.Array(Schema.String).annotate({
    description: "Installable legacy extensions possibly selected.",
  }),
  unavailable: Schema.Array(Schema.String).annotate({
    description: "Cohort names not offered by the target runtime's extensions list.",
  }),
  appendSelector: Schema.optionalKey(Schema.String).annotate({
    description: "Safe append path for missing names in the converted canonical file.",
  }),
  projectRequires: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description: "Cohort names declared as project requirements, not service requirements.",
  }),
});

export const ConfigTranslateDiagnostic = Schema.Struct({
  kind: ConfigTranslateDiagnosticKind.annotate({ description: "Diagnostic classification." }),
  sourceId: ConfigTranslateSourceId.annotate({ description: "Input source responsible for the diagnostic." }),
  keyPath: Schema.Array(Schema.Union([Schema.String, Schema.Int])).annotate({
    description: "Source object keys and array indices.",
  }),
  span: Schema.optionalKey(ConfigTranslateSpan.annotate({ description: "Optional source location." })),
  message: Schema.String.annotate({ description: "Human-readable diagnostic message." }),
  remediation: Schema.optionalKey(Schema.String.annotate({ description: "Suggested corrective action." })),
  compatibility: Schema.optionalKey(PhpExtensions),
  restoredPhpExtensions: Schema.optionalKey(
    Schema.Struct({
      service: Schema.String,
      targetLayer: LandofileLayer,
      names: Schema.Array(Schema.String).check(Schema.isMinLength(1)),
    }),
  ).annotate({ description: "PHP extensions added to a service in the converted output layer." }),
}).annotate(metadata("ConfigTranslateDiagnostic", "Source-attributed translation diagnostic."));

export type ConfigTranslateSourceId = typeof ConfigTranslateSourceId.Type;
export type ConfigTranslateDiagnosticKind = typeof ConfigTranslateDiagnosticKind.Type;
export type ConfigTranslateSpan = typeof ConfigTranslateSpan.Type;
export type ConfigTranslateDiagnostic = typeof ConfigTranslateDiagnostic.Type;
