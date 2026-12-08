package main

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
)

// execLookPath resolves program on the given PATH value, not necessarily this
// process's own. Container runtimes resolve argv[0] through relative PATH
// entries too, so a relative match is returned with its directory prefix.
func execLookPath(program, pathList string) (string, error) {
	if strings.Contains(program, "/") {
		return exec.LookPath(program)
	}
	for _, dir := range filepath.SplitList(pathList) {
		if dir == "" {
			dir = "."
		}
		if path, err := exec.LookPath(dir + "/" + program); err == nil {
			return path, nil
		}
	}
	return "", &exec.Error{Name: program, Err: exec.ErrNotFound}
}

func execLaunchFailure(streams helperIO, program string, err error) int {
	message := "cannot execute"
	code := 126
	switch {
	case errors.Is(err, exec.ErrNotFound), errors.Is(err, os.ErrNotExist), errors.Is(err, syscall.ENOENT):
		code, message = 127, "command not found"
	case errors.Is(err, syscall.EACCES), errors.Is(err, syscall.ENOEXEC):
		code = 126
	default:
		if pe, ok := err.(*os.PathError); ok && errors.Is(pe.Err, syscall.ENOENT) {
			code, message = 127, "command not found"
		}
	}
	fmt.Fprintf(streams.stderr, "lando: %s: %s\n", program, message)
	return code
}
