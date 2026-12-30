# llhttp 9.5.0

`llhttp-9.5.0.tar.gz` is the nodejs/llhttp release archive at
https://codeload.github.com/nodejs/llhttp/tar.gz/refs/tags/release/v9.5.0.
SHA-256 `956d68fbe263eecd774aadc4e8880fdb380526f712745ab4ee1402d251a3b362`.

The Provider stager verifies the archive and extracts the three generated C
sources, public header, and upstream `LICENSE-MIT`. Linux distribution includes
that notice without alteration. The standalone curl provider remains available
in its own workspace.

# QuickJS

`quickjs.tar.gz` is the same upstream archive as the native worker prototype:
https://codeload.github.com/bellard/quickjs/tar.gz/f0fd61a8dcbd85ab6cacd6fb48bef919c0bb6930
SHA-256 `d7a3db3e6713b6a379b1a4b982d849fef71138f808c184633a2ed5d8250c2890`.
The Linux x64 build checks this pin, inserts the dispatch fuel check, links
the engine statically without quickjs-libc and ships the upstream MIT license.
