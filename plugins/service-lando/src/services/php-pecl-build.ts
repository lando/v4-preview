export interface PeclBuild {
  readonly name: string;
  readonly version: string;
  /** `./configure` arguments, as shell text. */
  readonly configure?: ReadonlyArray<string>;
  /** Where the tarball keeps the extension's source, when not at its top level. */
  readonly sourceDir?: string;
  /**
   * Unpack the archive's single top-level directory into `/tmp/<name>-<version>`. GitHub commit
   * archives need this; PECL release tarballs already extract to that path.
   */
  readonly stripRoot?: true;
  /** File name in PHP's scan directory; the official helper's own name when omitted. */
  readonly iniName?: string;
}

/** Where the host-acquired release tarball lands in the image. */
export const peclTarballPath = ({ name, version }: Pick<PeclBuild, "name" | "version">): string =>
  `/tmp/lando-${name}-${version}.tgz`;

/**
 * Shell commands that compile, install and enable one release tarball, then delete its files. The
 * official PHP images keep the compiler toolchain in a layer of their own, so removing it would free
 * no space and would break any later step that compiles an extension.
 */
export const peclBuildCommands = (build: PeclBuild): ReadonlyArray<string> => {
  const source = `/tmp/${build.name}-${build.version}`;
  const configure = ["./configure", ...(build.configure ?? [])].join(" ");
  const extract =
    build.stripRoot === true
      ? `mkdir -p ${source} && tar -xzf ${peclTarballPath(build)} -C ${source} --strip-components=1`
      : `tar -xzf ${peclTarballPath(build)} -C /tmp`;
  return [
    extract,
    `( cd ${build.sourceDir === undefined ? source : `${source}/${build.sourceDir}`} && phpize && ${configure} && make -j"$(nproc)" && strip --strip-unneeded modules/*.so && make install )`,
    `docker-php-ext-enable ${build.iniName === undefined ? "" : `--ini-name ${build.iniName} `}${build.name}`,
    `rm -rf ${peclTarballPath(build)} ${source}`,
  ];
};
