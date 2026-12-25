import {
  type ConfigKeyBranch,
  INSTALLATION_CONFIG_KEYS,
  LANDOFILE_CONFIG_KEYS,
} from "./generated/config-key-candidates.ts";

export const configKeyCandidates = (
  document: "installation" | "app" | "global",
  prefix: string,
  services: readonly string[],
): readonly { value: string; description?: string }[] => {
  const candidates: { value: string; description?: string }[] = [];
  const visit = (branch: ConfigKeyBranch, parent: string): void => {
    const visitKey = (key: string, description: string | undefined, child: ConfigKeyBranch | undefined) => {
      const quoted = `[${JSON.stringify(key)}]`;
      const bare = /^[A-Za-z0-9_-]+$/u.test(key);
      const address =
        parent + (bare && !prefix.startsWith(`${parent}[`) ? (parent === "" ? key : `.${key}`) : quoted);
      if (child !== undefined && (prefix.startsWith(`${address}.`) || prefix.startsWith(`${address}[`))) {
        visit(child, address);
        return;
      }
      // A list can be completed as a value; its children are reachable only after a selector.
      const value = child?.keys !== undefined || child?.wildcard !== undefined ? `${address}.` : address;
      if (value.startsWith(prefix))
        candidates.push({ value, ...(description === undefined ? {} : { description }) });
    };
    for (const [key, description, child] of branch.keys ?? []) visitKey(key, description, child);
    const wildcard = branch.wildcard;
    if (typeof wildcard === "object") {
      const validName = new RegExp(wildcard.pattern, "u");
      // Once the user addresses a service, the schema supplies its fields even without an app index.
      const selected = /^(?:\.([A-Za-z0-9_-]+)|\["([^"]+)"\])(?=[.\x5b])/u.exec(prefix.slice(parent.length));
      const name = selected?.[1] ?? selected?.[2];
      if (selected !== null && name !== undefined && validName.test(name)) {
        visit(wildcard.branch, `${parent}${selected[0]}`);
        return;
      }
      for (const service of new Set(services)) {
        if (validName.test(service)) visitKey(service, undefined, wildcard.branch);
      }
    }
    const match = /^\[(\d+)\]/u.exec(prefix.slice(parent.length));
    if (match === null) return;
    const index = Number(match[1]);
    if (!Number.isSafeInteger(index)) return;
    const item = index < (branch.tuple?.length ?? 0) ? branch.tuple?.[index] : branch.items;
    const address = `${parent}${match[0]}`;
    if (item != null && (prefix.startsWith(`${address}.`) || prefix.startsWith(`${address}[`)))
      visit(item, address);
  };
  visit(document === "installation" ? INSTALLATION_CONFIG_KEYS : LANDOFILE_CONFIG_KEYS, "");
  return candidates;
};
