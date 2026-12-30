({ args, flags, format }) => {
  const visitor = args.join(" ") || "visitor";
  const text =
    flags.lang === "fr" ? `Bienvenue au jardin, ${visitor} !` : `Welcome to the garden, ${visitor}!`;
  return { kind: "result", result: { visitor, format }, text };
};
