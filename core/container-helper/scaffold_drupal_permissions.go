package main

import (
	"errors"
	"fmt"
	"io/fs"
	"iter"
	"os"
	"path/filepath"
	"strings"
)

func (s *scaffold) prepareExistingDrupalTesting(intent drupalSiteIntent, recordedMajor string, complete bool) error {
	if !intent.Testing {
		return nil
	}
	if complete {
		warned := make(map[string]bool)
		for path, err := range s.drupalTestDirectoryFailures(intent, true) {
			if !warned[path] {
				s.warnDrupalTestDirectory(path, err)
				warned[path] = true
			}
		}
	}
	return s.reportMissingDrupalPHPUnit(recordedMajor, intent.Major)
}

func (s *scaffold) warnDrupalTestDirectory(path string, err error) {
	fmt.Fprintf(s.streams.stderr, "Warning: could not prepare Drupal test directory %q: %s. Browser tests may fail until it is writable. After fixing it, run lando rebuild.\n",
		path, strings.Join(strings.Fields(err.Error()), " "))
}

func (s *scaffold) drupalTestDirectoryFailures(intent drupalSiteIntent, existingSite bool) iter.Seq2[string, error] {
	return func(yield func(string, error) bool) {
		appRoot := filepath.Clean(s.appRoot)
		webroot := filepath.Clean(intent.webrootAt(appRoot))
		rel, err := filepath.Rel(appRoot, webroot)
		if err != nil || !filepath.IsLocal(rel) {
			yield(webroot, errors.New("recipe.options.webroot leaves the app root"))
			return
		}
		first, _, _ := strings.Cut(rel, string(filepath.Separator))
		if first == "vendor" {
			yield(webroot, errors.New("recipe.options.webroot is inside vendor"))
			return
		}
		for _, subdir := range []string{"simpletest", "simpletest/browser_output", "default/files", "default/files/simpletest"} {
			path, err := s.prepareDrupalTestDir(filepath.Join(rel, "sites", subdir), existingSite)
			if err != nil && !yield(path, err) {
				return
			}
		}
	}
}

func (s *scaffold) prepareDrupalTestDir(relativePath string, existingSite bool) (string, error) {
	component := filepath.Clean(s.appRoot)
	path := filepath.Join(component, relativePath)
	exists := true
	for _, part := range strings.Split(relativePath, string(filepath.Separator)) {
		component = filepath.Join(component, part)
		info, err := os.Lstat(component)
		if errors.Is(err, fs.ErrNotExist) {
			if err := os.Mkdir(component, 0o755); err != nil {
				return component, err
			}
			if component == path {
				exists = false
			} else if existingSite && os.Geteuid() == 0 {
				// Composer runs as the project user and needs to write into these parents.
				if err := s.drupalPermissionCommand("chown", "-h", "--", "www-data", component); err != nil {
					return component, fmt.Errorf("could not give the Drupal project user access: %w", err)
				}
			}
			continue
		}
		if err != nil {
			return component, err
		}
		if !info.IsDir() {
			return component, errors.New("not a real directory")
		}
	}
	if os.Geteuid() != 0 {
		err := s.drupalPermissionCommand("sh", "-ec", `test "$(id -u)" = "$(id -u www-data)" && test -w "$1"`, "lando-drupal-test-access", path)
		if err != nil {
			return path, fmt.Errorf("Drupal test worker cannot write: %w", err)
		}
		return path, nil
	}
	workerCanWrite := func() error {
		return s.drupalPermissionCommand("runuser", "-u", "www-data", "--", "test", "-w", path)
	}
	if exists && existingSite && workerCanWrite() == nil {
		return path, nil
	}
	if err := s.drupalPermissionCommand("chown", "-h", "--", "www-data", path); err != nil {
		return path, fmt.Errorf("could not give the Drupal test worker access: %w", err)
	}
	if err := workerCanWrite(); err != nil {
		return path, fmt.Errorf("Drupal test worker cannot write: %w", err)
	}
	return path, nil
}

func (s *scaffold) drupalPermissionCommand(name string, args ...string) error {
	command, err := s.scaffoldCommand(s.appRoot, name, args...)
	if err != nil {
		return err
	}
	command.Stdout, command.Stderr = nil, nil
	output, err := command.CombinedOutput()
	if err != nil {
		if detail := strings.TrimSpace(string(output)); detail != "" {
			return fmt.Errorf("%w: %s", err, detail)
		}
	}
	return err
}
