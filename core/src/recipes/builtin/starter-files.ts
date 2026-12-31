import { findBundledTemplate } from "@lando/scaffold/bundled-templates";

/** Read unrendered text so direct init keeps its own renderer and snapshot digests. */
export const starterFiles = (template: string) => {
  const files = findBundledTemplate(template)?.directories.get("files");
  return (path: string): string => {
    const encoded = files?.get(path);
    if (encoded === undefined) throw new Error(`Missing bundled starter file: ${template}/files/${path}`);
    return Buffer.from(encoded, "base64").toString("utf8");
  };
};
