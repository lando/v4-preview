import type { ConfigKeyDescription } from "@lando/sdk/schema";
import { type UiBlock, uiDocument, uiKv, uiTable, uiText } from "@lando/sdk/ui";
import {
  type RenderContext,
  type UiDocumentResult,
  renderDocumentOrText,
  uiDocumentResult,
} from "../renderer-boundary";

export const presentConfigKeyDescription = (
  description: ConfigKeyDescription,
  document: string,
): UiDocumentResult => {
  const blocks: UiBlock[] = [];
  if (description.description !== undefined)
    blocks.push(uiText(description.description, { codeSpans: true }));
  if ("default" in description) {
    blocks.push(uiKv([{ label: "Default", value: JSON.stringify(description.default) }]));
  }
  if (description.keys !== undefined) {
    blocks.push(
      uiTable(
        ["Key", "Takes"],
        description.keys.map((child) => [child.key, { text: child.summary, codeSpans: true }]),
      ),
    );
  }
  return uiDocumentResult(
    uiDocument({
      title: description.key === "" ? document : description.key,
      tone: "info",
      subtitle: description.summary,
      ...(blocks.length === 0 ? {} : { blocks }),
    }),
    () => {
      const lines = [
        `${description.key === "" ? document : `\`${description.key}\``} takes ${description.summary}.`,
      ];
      if (description.description !== undefined) lines.push(description.description);
      if ("default" in description) lines.push(`Default: ${JSON.stringify(description.default)}`);
      if (description.keys !== undefined) {
        const width = Math.max(3, ...description.keys.map(({ key }) => key.length));
        lines.push(`${"KEY".padEnd(width)}  TAKES`);
        for (const child of description.keys) lines.push(`${child.key.padEnd(width)}  ${child.summary}`);
      }
      return lines.join("\n");
    },
  );
};

export const renderConfigKeyDescription = (
  description: ConfigKeyDescription,
  document: string,
  ctx?: RenderContext,
): string => renderDocumentOrText(presentConfigKeyDescription(description, document), ctx);
