package main

import (
	"context"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
)

type helperIO struct {
	stdin  io.Reader
	stdout io.Writer
	stderr io.Writer
	env    map[string]string
}

func main() {
	env := make(map[string]string)
	for _, entry := range os.Environ() {
		name, value, ok := strings.Cut(entry, "=")
		if ok {
			env[name] = value
		}
	}
	os.Exit(dispatch(os.Args[0], os.Args[1:], helperIO{os.Stdin, os.Stdout, os.Stderr, env}))
}

func dispatch(argv0 string, args []string, streams helperIO) int {
	switch filepath.Base(argv0) {
	case "lando":
		return runHostProxy(context.Background(), args, streams)
	case "xdg-open", "open":
		return runHostOpen(context.Background(), args, streams)
	case "lando-create-project":
		return runCreateProject(args, streams, nil)
	case "lando-drupal-scaffold":
		return runDrupalScaffold(args, streams, nil)
	case "lando-drupal-cms-scaffold":
		return runDrupalCmsScaffold(args, streams, nil)
	case "lando-" + drupalContribSyncCommand:
		return runDrupalContribSync(args, streams, nil)
	}
	if len(args) > 0 {
		switch args[0] {
		case "checkpoint-export-serve", "checkpoint-export-client":
			if len(args) != 1 {
				return 64
			}
			return runCheckpointExport(args[0], streams)
		case "exec-run":
			return runExecRun(args[1:], streams)
		case "service-run":
			return runServiceRun(args[1:], streams)
		case "schedule-serve":
			return runScheduleServe(args[1:], streams)
		case "schedule-run":
			return runScheduleRun(args[1:], streams)
		case "park":
			return runPark(args[1:], streams)
		case "exec-signal":
			return runExecSignal(argv0, args[1:])
		case "log-file":
			if err := runLogFile(streams.stdin, streams.stdout); err != nil {
				fmt.Fprintln(streams.stderr, err)
				return 1
			}
			return 0
		case "probe-http":
			return runProbeHTTP(args[1:], streams)
		case "probe-tcp":
			return runProbeTCP(args[1:], streams)
		case initVolumeRootsCommand:
			return runInitVolumeRoots(args[1:], streams)
		case wordpressPluginSyncCommand:
			return runWordpressPluginSync(args[1:], streams, nil)
		}
	}
	fmt.Fprintln(streams.stderr, "Usage: lando [args...] (host-proxy client) | lando-container-helper exec-run --nonce <hex> [--tty <cols>x<rows>] [--umask-if-zero <mask>] -- <argv> | lando-container-helper service-run --stop-signal <decimal> --stop-timeout <seconds> -- <argv> | "+scheduleServeUsage+" | "+scheduleRunUsage+" | "+parkUsage+" | lando-container-helper log-file | lando-container-helper probe-http --url <url> --timeout <seconds> | lando-container-helper probe-tcp --host <host> --port <port> --timeout <seconds> [-- <argv>...] | "+initVolumeRootsUsage+" | lando-container-helper wordpress-plugin-sync <type> <slug> <version> | lando-create-project <package> [<version>] [--no-scripts] | "+drupalScaffoldUsage+" | "+drupalCmsScaffoldUsage+" | "+drupalContribUsage)
	return 64
}
