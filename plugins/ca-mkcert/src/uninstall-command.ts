export const quote = (value: string): string =>
  /^[\w@%+=:,./-]+$/u.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;

export const runCommand = (command: string): string => `Run \`${command}\`.`;
