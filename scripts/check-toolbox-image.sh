#!/usr/bin/env bash
set -euo pipefail

IMAGE="$(bun -e 'import { TOOLBOX_IMAGE } from "./core/src/recipes/builtin/toolbox/image.ts"; process.stdout.write(TOOLBOX_IMAGE)')"
CONTAINER="$(docker run --init --detach "$IMAGE" sleep infinity)"
trap 'docker rm --force "$CONTAINER" >/dev/null' EXIT
docker exec "$CONTAINER" bash -c '
  set -e
  . /etc/os-release
  test "$ID" = debian
  test "$VERSION_ID" = 12
  printf "%s (%s): bash exec passed\n" "$PRETTY_NAME" "$(dpkg --print-architecture)"
'
