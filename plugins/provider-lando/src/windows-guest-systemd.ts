/**
 * Runs `command` where the WSL machine's own systemd can see it. WSL launches the guest's systemd in
 * a separate PID and mount namespace. A direct `wsl.exe --exec systemctl` cannot reach its bus, and
 * `podman machine ssh` inherits unrelated host SSH configuration. Select exactly one root system
 * manager inside this machine, then enter its namespaces.
 */
export const wslGuestSystemdScript = (command: string): string => `
outer_ns=$(readlink /proc/1/ns/pid)
[ -n "$outer_ns" ] || { echo 'Host PID namespace not found' >&2; exit 1; }
systemd_pid=
for proc in /proc/[0-9]*; do
  [ "$(cat "$proc/comm" 2>/dev/null)" = systemd ] || continue
  [ "$(stat -c %u "$proc" 2>/dev/null)" = 0 ] || continue
  guest_ns=$(readlink "$proc/ns/pid" 2>/dev/null)
  [ -n "$guest_ns" ] && [ "$guest_ns" != "$outer_ns" ] || continue
  [ "$(awk '/^NSpid:/ { print $NF }' "$proc/status" 2>/dev/null)" = 1 ] || continue
  [ -z "$systemd_pid" ] || { echo 'Multiple guest systemd processes' >&2; exit 1; }
  systemd_pid=\${proc##*/}
done
[ -n "$systemd_pid" ] || { echo 'Guest systemd process not found' >&2; exit 1; }
exec nsenter --target "$systemd_pid" --mount --pid -- ${command}
`;
