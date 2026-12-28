// npm and npx themselves use an env shebang; select the image's Node as well.
export const stockNodeCommand = (name: string): [string, ...string[]] =>
  name === "npm" || name === "npx"
    ? ["/usr/local/bin/node", `/usr/local/bin/${name}`]
    : [`/usr/local/bin/${name}`];
