type ConfigPath = readonly (string | number)[];

/** The authored value sites where `${secret:...}` creates a binding, in documentation order. */
export const SECRET_BINDING_SITES: ReadonlyArray<{
  readonly label: string;
  readonly paths: ReadonlyArray<string>;
  readonly matches: (path: ConfigPath) => boolean;
}> = [
  {
    label: "a service `environment` value",
    paths: ["services.<name>.environment.<KEY>"],
    matches: (path) => path[0] === "services" && path[2] === "environment" && path.length === 4,
  },
  {
    label: "a database password",
    paths: ["services.<name>.creds.password", "services.<name>.creds.rootPassword"],
    matches: (path) =>
      path[0] === "services" &&
      path[2] === "creds" &&
      path.length === 4 &&
      (path[3] === "password" || path[3] === "rootPassword"),
  },
  {
    label: "a tooling `env` value",
    paths: ["tooling.<task>.env.<KEY>", "tooling.<task>.cmds.<index>.env.<KEY>", "toolingDefaults.env.<KEY>"],
    matches: (path) =>
      (path[0] === "tooling" &&
        ((path[2] === "env" && path.length === 4) ||
          (path[2] === "cmds" && path[4] === "env" && path.length === 6))) ||
      (path[0] === "toolingDefaults" && path[1] === "env" && path.length === 3),
  },
  {
    label: "a tooling var `env` value",
    paths: ["tooling.<task>.vars.<name>.env.<KEY>"],
    matches: (path) => path[0] === "tooling" && path[2] === "vars" && path[4] === "env" && path.length === 6,
  },
  {
    label: "an event step `env` value",
    paths: ["events.<event>.<index>.env.<KEY>"],
    matches: (path) =>
      path[0] === "events" && typeof path[2] === "number" && path[3] === "env" && path.length === 5,
  },
];

export const eligibleBindingPath = (path: ConfigPath): boolean =>
  SECRET_BINDING_SITES.some((site) => site.matches(path));

/** The remediation for a secret reference outside every binding site. */
export const SECRET_BINDING_SITES_SUGGESTION = `Use \${secret:...} only in ${new Intl.ListFormat("en", {
  type: "disjunction",
}).format(
  SECRET_BINDING_SITES.map((site) => site.label.replaceAll("`", "")),
)}. Write $\${secret:...} to keep the text literal.`;
