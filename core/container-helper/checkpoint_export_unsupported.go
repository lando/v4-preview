//go:build !linux

package main

import "fmt"

func runCheckpointExport(_ string, streams helperIO) int {
	fmt.Fprintln(streams.stderr, "Managed checkpoint export requires Linux.")
	return 1
}
