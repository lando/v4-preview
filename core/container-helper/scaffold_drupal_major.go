package main

import (
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

//go:embed drupal-majors.json
var drupalMajorsJSON []byte

type drupalMajor struct {
	number    string
	Drush     string `json:"drush"`
	PHP       string `json:"php"`
	EndOfLife string `json:"endOfLife"`
}

var drupalMajors, drupalMajorsError = func() (map[string]drupalMajor, error) {
	var table map[string]drupalMajor
	err := json.Unmarshal(drupalMajorsJSON, &table)
	return table, err
}()

var composerNormalizedRelease = regexp.MustCompile(`^([1-9][0-9]*)\.[0-9]+\.[0-9]+\.[0-9]+(?:-.+)?$`)

func installedDrupalCoreMajor(appRoot string) string {
	path := filepath.Join(appRoot, "vendor", "composer", "installed.json")
	if !isRegularFile(path) {
		return ""
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	var installed struct {
		Packages []struct {
			Name    string `json:"name"`
			Version string `json:"version_normalized"`
		} `json:"packages"`
	}
	if err := json.Unmarshal(data, &installed); err != nil {
		return ""
	}
	for _, pkg := range installed.Packages {
		if pkg.Name == "drupal/core" {
			if version := composerNormalizedRelease.FindStringSubmatch(pkg.Version); version != nil {
				return version[1]
			}
			break
		}
	}
	return ""
}

func lookupDrupalMajor(number string) (drupalMajor, error) {
	if drupalMajorsError != nil {
		return drupalMajor{}, fmt.Errorf("Could not read the bundled Drupal major policy: %w", drupalMajorsError)
	}
	major, known := drupalMajors[number]
	if !known {
		supported := slices.Sorted(maps.Keys(drupalMajors))
		return drupalMajor{}, fmt.Errorf("Drupal major %s is not supported. Supported majors: %s.", number, strings.Join(supported, ", "))
	}
	major.number = number
	return major, nil
}

func (major drupalMajor) beforeComposer(streams helperIO) error {
	version, err := readPHPMajorMinor(streams.env)
	if err != nil {
		return fmt.Errorf("Drupal %s needs PHP %s or newer: %w", major.number, major.PHP, err)
	}
	ok, err := phpVersionAtLeast(version, major.PHP)
	if err != nil {
		return fmt.Errorf("Drupal %s needs PHP %s or newer: %w", major.number, major.PHP, err)
	}
	if !ok {
		return fmt.Errorf("Drupal %s needs PHP %s or newer; this appserver runs PHP %s. Set recipe.options.php to %s or newer in .lando.yml, then run lando restart.", major.number, major.PHP, version, major.PHP)
	}
	if major.EndOfLife != "" {
		current := make([]string, 0, len(drupalMajors))
		for _, number := range slices.Sorted(maps.Keys(drupalMajors)) {
			if drupalMajors[number].EndOfLife == "" {
				current = append(current, number)
			}
		}
		last := len(current) - 1
		suggestion := strings.Join(current, ", ")
		if last > 0 {
			suggestion = strings.Join(current[:last], ", ") + " or " + current[last]
		}
		fmt.Fprintf(streams.stderr, "Drupal %s reached end of life on %s, and Composer may refuse its releases because of security advisories. Set recipe.options.drupal to %s.\n", major.number, major.EndOfLife, suggestion)
	}
	return nil
}

func readPHPMajorMinor(env map[string]string) (string, error) {
	binary, err := lookPathIn(env, "php")
	if err != nil {
		return "", err
	}
	command := exec.Command(binary, "-r", `echo PHP_MAJOR_VERSION.".".PHP_MINOR_VERSION;`)
	command.Env = environSlice(env)
	output, err := command.Output()
	if err != nil {
		return "", fmt.Errorf("php could not report its version: %w", err)
	}
	version := strings.TrimSpace(string(output))
	if version == "" {
		return "", errors.New("php reported an empty version")
	}
	return version, nil
}

func phpVersionAtLeast(version, minimum string) (bool, error) {
	currentMajor, currentMinor, err := parsePHPMajorMinor(version)
	if err != nil {
		return false, err
	}
	minMajor, minMinor, err := parsePHPMajorMinor(minimum)
	if err != nil {
		return false, err
	}
	return currentMajor > minMajor || (currentMajor == minMajor && currentMinor >= minMinor), nil
}

func parsePHPMajorMinor(version string) (int, int, error) {
	majorText, minorText, _ := strings.Cut(version, ".")
	major, majorErr := strconv.Atoi(majorText)
	minor, minorErr := strconv.Atoi(minorText)
	if majorErr != nil || minorErr != nil || major < 0 || minor < 0 {
		return 0, 0, fmt.Errorf("unrecognized PHP version %q", version)
	}
	return major, minor, nil
}
