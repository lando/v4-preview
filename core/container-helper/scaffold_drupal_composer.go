package main

import (
	"bytes"
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
)

type drupalComposerDependencies struct {
	Require    map[string]string `json:"require"`
	RequireDev map[string]string `json:"require-dev"`
	Extra      json.RawMessage   `json:"extra"`
}

func (s *scaffold) drupalComposerDependencies() *drupalComposerDependencies {
	manifest := filepath.Join(s.appRoot, "composer.json")
	if !isRegularFile(manifest) {
		return nil
	}
	data, err := os.ReadFile(manifest)
	if err != nil {
		return nil
	}
	var dependencies *drupalComposerDependencies
	if err := json.Unmarshal(data, &dependencies); err != nil {
		return nil
	}
	return dependencies
}

// drupalComposerWebroot is empty when composer.json names no scaffold web root.
func (s *scaffold) drupalComposerWebroot() string {
	project := s.drupalComposerDependencies()
	if project == nil {
		return ""
	}
	var extra struct {
		Scaffold struct {
			Locations struct {
				Webroot string `json:"web-root"`
			} `json:"locations"`
		} `json:"drupal-scaffold"`
	}
	if err := json.Unmarshal(project.Extra, &extra); err != nil || extra.Scaffold.Locations.Webroot == "" {
		return ""
	}
	return filepath.Clean(extra.Scaffold.Locations.Webroot)
}

func (s *scaffold) declaresDrupalProject() bool {
	dependencies := s.drupalComposerDependencies()
	if dependencies == nil {
		return false
	}
	for _, name := range []string{"drupal/core", "drupal/core-recommended", "drupal/cms", "drupal/drupal_cms_starter"} {
		if _, declared := dependencies.Require[name]; declared {
			return true
		}
	}
	return false
}

func (s *scaffold) reportMissingDrupalPHPUnit(recordedMajor, requestedMajor string) error {
	phpunit, err := scaffoldOutputExists(filepath.Join(s.appRoot, "vendor", "bin", "phpunit"), fs.FileMode.IsRegular)
	if err != nil || phpunit {
		return nil
	}
	// Drupal 12 release packages omit core/tests.
	if cmp.Or(installedDrupalCoreMajor(s.appRoot), recordedMajor, requestedMajor) == "12" {
		return nil
	}
	dependencies := s.drupalComposerDependencies()
	if dependencies == nil {
		return nil
	}
	const coreDev = "drupal/core-dev"
	_, required := dependencies.Require[coreDev]
	_, devRequired := dependencies.RequireDev[coreDev]
	switch {
	case required || devRequired:
		_, err = fmt.Fprintln(s.streams.stdout, "PHPUnit is not installed. Run lando composer install")
	case isRegularFile(filepath.Join(s.appRoot, "vendor", "autoload.php")):
		_, err = fmt.Fprintln(s.streams.stdout, "PHPUnit is not installed. Run lando composer require --dev drupal/core-dev -W")
	}
	return err
}

func (i drupalSiteIntent) prepareComposer(stage string) (string, error) {
	path := filepath.Join(stage, "composer.json")
	data, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	var manifest struct {
		Require map[string]string `json:"require"`
	}
	if err := json.Unmarshal(data, &manifest); err != nil {
		return "", err
	}
	constraint := manifest.Require["drupal/core-recommended"]
	if constraint == "" {
		return "", errors.New("the Drupal template does not constrain drupal/core-recommended")
	}
	if i.Webroot == "web" {
		return constraint, nil
	}

	var fields map[string]json.RawMessage
	if err := json.Unmarshal(data, &fields); err != nil {
		return "", err
	}
	var extra map[string]json.RawMessage
	if err := json.Unmarshal(fields["extra"], &extra); err != nil {
		return "", err
	}
	var scaffold map[string]json.RawMessage
	if err := json.Unmarshal(extra["drupal-scaffold"], &scaffold); err != nil {
		return "", err
	}
	var locations map[string]string
	if err := json.Unmarshal(scaffold["locations"], &locations); err != nil {
		return "", err
	}
	if locations["web-root"] != "web/" {
		return "", errors.New("the Drupal template no longer uses web/ as its scaffold root")
	}
	locations["web-root"] = i.Webroot + "/"
	if scaffold["locations"], err = json.Marshal(locations); err != nil {
		return "", err
	}
	if extra["drupal-scaffold"], err = json.Marshal(scaffold); err != nil {
		return "", err
	}
	if extra["installer-paths"], err = relocateDrupalInstallerPaths(extra["installer-paths"], i.Webroot); err != nil {
		return "", err
	}
	if fields["extra"], err = json.Marshal(extra); err != nil {
		return "", err
	}
	output, err := json.MarshalIndent(fields, "", "    ")
	if err != nil {
		return "", err
	}
	stagedRoot := filepath.Join(stage, "web")
	info, err := os.Lstat(stagedRoot)
	switch {
	case errors.Is(err, fs.ErrNotExist):
	case err != nil:
		return "", err
	case !info.IsDir():
		return "", errors.New("the Drupal template's staged web path is not a directory")
	default:
		if err := renameNoReplace(stagedRoot, filepath.Join(stage, i.Webroot)); err != nil {
			return "", fmt.Errorf("could not move the Drupal template's staged web directory: %w", err)
		}
	}
	return constraint, os.WriteFile(path, append(output, '\n'), 0o644)
}

func relocateDrupalInstallerPaths(data json.RawMessage, webroot string) (json.RawMessage, error) {
	keys, values, err := orderedObjectKeys(data)
	if err != nil {
		return nil, err
	}
	if _, found := values["web/core"]; !found {
		return nil, errors.New("the Drupal template does not install core under web/")
	}
	var output bytes.Buffer
	output.WriteByte('{')
	seen := make(map[string]bool, len(keys))
	for index, key := range keys {
		target := key
		if tail, found := strings.CutPrefix(key, "web/"); found {
			target = webroot + "/" + tail
		}
		if seen[target] {
			return nil, fmt.Errorf("duplicate Drupal installer path %q", target)
		}
		seen[target] = true
		if index > 0 {
			output.WriteByte(',')
		}
		name, _ := json.Marshal(target) // Encoding a string cannot fail.
		output.Write(name)
		output.WriteByte(':')
		output.Write(values[key])
	}
	output.WriteByte('}')
	return output.Bytes(), nil
}
