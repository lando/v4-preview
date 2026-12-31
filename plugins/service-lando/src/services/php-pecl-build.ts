import type { SupportedPhpVersion } from "./default-images.ts";

export interface PeclBuild {
  readonly name: string;
  readonly version: string;
  /** The PHP version it is compiled for. */
  readonly php: SupportedPhpVersion;
  /** `./configure` arguments, as shell text. */
  readonly configure?: ReadonlyArray<string>;
  /** Where the tarball keeps the extension's source, when not at its top level. */
  readonly sourceDir?: string;
  /** Shell command that edits the unpacked source before it is compiled. */
  readonly patch?: string;
  /** File name in PHP's scan directory; the official helper's own name when omitted. */
  readonly iniName?: string;
}

/** Where the host-acquired release tarball lands in the image. */
export const peclTarballPath = ({ name, version }: Pick<PeclBuild, "name" | "version">): string =>
  `/tmp/lando-${name}-${version}.tgz`;

/**
 * Names a PHP version dropped from its headers, and the ones its UPGRADING.INTERNALS says to use
 * instead. Each pair takes the same arguments, so releases that still use the old names compile.
 */
const RENAMED_MACROS: Partial<Record<SupportedPhpVersion, Readonly<Record<string, string>>>> = {
  "8.6": {
    INI_BOOL: "zend_ini_bool_literal",
    INI_INT: "zend_ini_long_literal",
    INI_STR: "zend_ini_string_literal",
    XtOffsetOf: "offsetof",
    zval_dtor: "zval_ptr_dtor_nogc",
  },
};

/**
 * The image's GCC 12 only warns about a call to a function PHP does not have, or a value of the wrong
 * type. The extension then loads and kills PHP when that code runs. GCC 14 refuses these; so does this.
 */
const STRICT_CFLAGS = [
  "-Werror=implicit-function-declaration",
  "-Werror=implicit-int",
  "-Werror=incompatible-pointer-types",
  "-Werror=int-conversion",
].join(" ");

/**
 * Shell commands that compile, install and enable one release tarball, then delete its files. The
 * official PHP images keep the compiler toolchain in a layer of their own, so removing it would free
 * no space and would break any later step that compiles an extension.
 */
export const peclBuildCommands = (build: PeclBuild): ReadonlyArray<string> => {
  const release = `${build.name}-${build.version}`;
  const source = `/tmp/${release}`;
  const macros = Object.entries(RENAMED_MACROS[build.php] ?? {})
    .map(([name, replacement]) => `-D${name}=${replacement}`)
    .join(" ");
  const configure = [
    ...(macros === "" ? [] : [`CPPFLAGS="${macros}"`]),
    `CFLAGS="-O2 ${STRICT_CFLAGS}"`,
    "./configure",
    ...(build.configure ?? []),
  ].join(" ");
  return [
    // Every release also has a package.xml beside its directory, which builds running together would fight over.
    `tar -xzf ${peclTarballPath(build)} -C /tmp ${release}`,
    `( cd ${build.sourceDir === undefined ? source : `${source}/${build.sourceDir}`} && ${build.patch === undefined ? "" : `${build.patch} && `}phpize && ${configure} && make -j"$(nproc)" && strip --strip-unneeded modules/*.so && make install )`,
    `docker-php-ext-enable ${build.iniName === undefined ? "" : `--ini-name ${build.iniName} `}${build.name}`,
    `rm -rf ${peclTarballPath(build)} ${source}`,
  ];
};
