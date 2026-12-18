/**
 * `@lando/sdk/ui` — renderer-neutral declarative terminal UI primitives.
 *
 * Built-in and plugin commands describe structured output with {@link UiDocument}
 * and composable {@link UiBlock} components (`rows`, `table`, `kv`, `list`,
 * `text`, `code`, `diff`, `callout`). Active renderers own painting: the default
 * `lando` TTY renderer paints the unified open-right pink rail (or a compact
 * verdict when `variant: "compact"`), while plain/non-TTY renderers emit clean
 * undecorated text, with secret redaction applied before paint.
 */
export * from "./helpers.ts";
export * from "./plain.ts";
export * from "./schema.ts";
