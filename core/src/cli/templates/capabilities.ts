import type { LoadedTemplate } from "./files";

interface TemplateCapabilities {
  /** `restricted` renders with answers, mode, destination and template only. */
  readonly scopes: "full" | "restricted";
  /** `literal` uses a string question default as written instead of evaluating it. */
  readonly defaults: "expression" | "literal";
  /** `strict` refuses symlinked ancestors and alternate spellings of the destination. */
  readonly destination: "canonical" | "strict";
  readonly consent: "exempt" | "required";
}

/** What each template source may reach. Remote content stays as narrow as Git admission made it. */
export const TEMPLATE_CAPABILITIES = {
  bundled: {
    scopes: "full",
    defaults: "expression",
    destination: "canonical",
    consent: "exempt",
  },
  local: {
    scopes: "full",
    defaults: "expression",
    destination: "canonical",
    consent: "exempt",
  },
  remote: {
    scopes: "restricted",
    defaults: "literal",
    destination: "strict",
    consent: "required",
  },
} as const satisfies Record<LoadedTemplate["kind"], TemplateCapabilities>;
