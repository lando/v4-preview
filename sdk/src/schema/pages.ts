import { Schema } from "effect";
import { layerMerge } from "./layer-merge.ts";
import { ServiceName } from "./primitives.ts";
import { indexedPropertyNameCheck, propertyNameCheckedRecord } from "./property-name-check.ts";
import { userNamedKeys } from "./user-named-keys.ts";

// ============================================================================
// Named pages of an app, authored under top-level `pages:`.
// ============================================================================

/** A page name holds no dot, which is what separates it from a hostname. */
const PAGE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/u;

const PagePath = Schema.String.check(
  Schema.isPattern(/^(?![A-Za-z][A-Za-z0-9+.-]*:\/\/)/u, {
    message: "A page takes a path such as user/login, not a full URL. Use only the part after the hostname.",
  }),
);

const PageTarget = Schema.Struct({
  service: ServiceName.annotate({ description: "Service that serves the page." }),
  path: Schema.optionalKey(
    PagePath.annotate({
      description: "Path of the page on that service, such as admin/. Omit it for the front page.",
    }),
  ),
}).annotate({ description: "A page of one service." });

export const PageInput = layerMerge(
  Schema.Union([
    PagePath.annotate({ description: "Path of the page under the URL `lando open` opens." }),
    PageTarget,
  ]),
  { kind: "replace" },
).annotate({
  identifier: "PageInput",
  title: "Page Input",
  description:
    "A page `lando open` opens by name: a path such as user/login, or an object naming the service that serves it.",
});
export type PageInput = typeof PageInput.Type;

export const LandofilePages = propertyNameCheckedRecord(
  Schema.Record(Schema.String, PageInput).annotate(userNamedKeys),
  indexedPropertyNameCheck(
    PAGE_NAME,
    "Expected a page name of letters, digits, hyphens, or underscores that starts with a letter or digit.",
  ),
);

/** A page as an app plan carries it, in authored order. */
export const PagePlan = Schema.Struct({
  name: Schema.String.annotate({ description: "Name `lando open <name>` takes." }),
  service: Schema.optionalKey(ServiceName).annotate({
    description: "Service the page names. Omitted when the page follows what `lando open` opens.",
  }),
  path: Schema.String.annotate({
    description: "Path of the page under its URL; empty for the front page.",
  }),
}).annotate({
  identifier: "PagePlan",
  title: "Page Plan",
  description: "A page named under `pages:` in the Landofile, with its expressions resolved.",
});
export type PagePlan = typeof PagePlan.Type;

export const isPageName = (name: string): boolean => PAGE_NAME.test(name);
