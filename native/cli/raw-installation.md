# Empty installation file observation

The Linux CLI admits exactly `meta:config --source raw --format=json` and
`meta:config --source=raw --format=json`. Short aliases, selectors, merged
settings and validation stay outside this observation. The direct CLI exposes
no trusted switch for disabling user sources. An empty root variable does
not disable them.

In a minimal environment with explicit telemetry opt-out, select the
configuration root using agreeing nonempty LANDO_USER_CONF_ROOT and
LANDO_CONFIG__USER_CONF_ROOT, then XDG_CONFIG_HOME/lando, then
HOME/.config/lando. The closed name inventory in raw_installation.blood
rejects duplicates and unknown inputs. No data/cache/plugin root values or
settings contents are needed. A conflicting override never falls through.

The OS working directory is the only anchor. This supports launches from
a private installation parent, the configuration directory itself, or a
private HOME or XDG_CONFIG_HOME. Launches from arbitrary apps with settings
elsewhere remain unsupported. The anchor must be owned by the unprivileged
process user with no group or other mode access on tmpfs, ext4-family, XFS
or Btrfs. The C observer checks the physical cwd before and after traversal,
including absolute openat2 reachability and identity. PWD and environment
strings confer no authority. Below cwd it admits only one direct directory
or the fixed Linux default suffix .config/lando. Existing directories must
be owned, searchable by owner and free of group and other write bits. No
symlinks or mount crossings below cwd are followed.

RawObservation is a separate metadata FFI. C operates with process authority
outside Blood's service checks. An unchanged parent and a no-follow ENOENT
for the next component are required. An existing config.yml of any kind,
other errors or uncertainty give the ordinary generic refusal. No listing,
file read or path output is required. This is a point observation under the
normal process namespace, with checks for ordinary replacement. It cannot
establish durable control, guard future use or authorize writes or execution.

From native after the frozen build, run
`python3 -B test-raw-installation.py /path/to/compiled/reference/lando`
with an optional second argument for a staged native executable. The test
uses disposable layouts and a separate C link fixture for lookup errors.
