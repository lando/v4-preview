import { uiVerdict } from "@lando/sdk/ui";
import { type RenderContext, renderUiResult } from "../ui-render";
import type { PluginPublishResult } from "./plugin-publish";

export const renderPluginPublishResult = (result: PluginPublishResult, ctx?: RenderContext): string => {
  const outcome = result.dryRun
    ? "dry-run (no publish)"
    : result.published
      ? "published"
      : `failed (exit ${result.exitCode})`;
  return renderUiResult(
    uiVerdict({
      title: result.dryRun
        ? `Plugin publish preview · ${result.pluginName}`
        : result.published
          ? `Published ${result.pluginName}`
          : `Publish failed · ${result.pluginName}`,
      tone: result.dryRun ? "info" : result.published ? "ok" : "error",
      ...(result.dryRun || result.published ? {} : { subtitle: `exit ${result.exitCode}` }),
      kv: [
        { label: "Registry", value: result.registry },
        { label: "Tag", value: result.tag },
        { label: "Validation", value: "ok", tone: "ok" },
        { label: "Contents", value: result.packageContents.join(", ") || "—" },
      ],
    }),
    ctx,
    () =>
      [
        `plugin-publish: ${result.pluginName}`,
        `registry: ${result.registry}`,
        `tag: ${result.tag}`,
        `contents: ${result.packageContents.join(", ")}`,
        "validation: ok",
        `result: ${outcome}`,
      ].join("\n"),
  );
};
