import { Schema } from "effect";

import { ServiceName } from "./primitives.ts";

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
