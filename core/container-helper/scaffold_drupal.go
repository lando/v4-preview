package main

import (
	"bytes"
	"errors"
	"fmt"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
)

var drupalMajorPattern = regexp.MustCompile(`^[0-9]+$`)

const drupalSupportedDrushConstraint = "^12.5 || ^13.8"
const drupal12DrushConstraint = "^14@dev"

// drupalMajorPolicy is the per-major scaffold contract.
//
// Drupal 12 uses drush/drush:^14@dev as an unsupported interim until Drush 15
// gains a database-backed install (see #3188). A constraint that contains
// "@dev" also sets Composer minimum-stability to "dev" and prefer-stable to
// true, which Drush 14 needs for grasmash/yaml-cli and
// chi-teck/drupal-code-generator 4.x-dev. An empty drushConstraint refuses
// that major.
type drupalMajorPolicy struct {
	minPHP          string
	drushConstraint string
}

var drupalMajorPolicies = map[string]drupalMajorPolicy{
	"10": {drushConstraint: drupalSupportedDrushConstraint},
	"11": {drushConstraint: drupalSupportedDrushConstraint},
	"12": {minPHP: "8.5", drushConstraint: drupal12DrushConstraint},
}

func runDrupalScaffold(args []string, streams helperIO, crash func(string)) int {
	if len(args) == 0 || !drupalMajorPattern.MatchString(args[0]) {
		return reportDrupalScaffoldUsage(streams, drupalScaffoldUsage)
	}
	intent, err := parseDrupalSiteIntent(args[1:], args[0])
	if errors.Is(err, errDrupalSiteArgs) {
		return reportDrupalScaffoldUsage(streams, drupalScaffoldUsage)
	}
	if err := requireDrupalMajorPHP(intent.Major, streams.env); err != nil {
		return scaffoldResult(err, streams)
	}
	constraint, err := drushConstraintForDrupalMajor(intent.Major)
	if err != nil {
		return scaffoldResult(err, streams)
	}
	appRoot := envValue(streams.env, "LANDO_DRUPAL_APP_ROOT")
	if appRoot == "" {
		appRoot = "/app"
	}
	s := newScaffold(
		"drupal-scaffold",
		"Drupal",
		"drupal-scaffold",
		fmt.Sprintf("Drupal is already scaffolded at %s.", appRoot),
		"",
		appRoot,
		streams,
		crash,
	)
	err = s.executeDrupalSite(intent, func(stage string, _ *scaffoldManifest) error {
		if err := s.runCommand(
			appRoot,
			"composer",
			"create-project",
			"drupal/recommended-project:^"+intent.Major,
			stage,
			"--no-install", "--no-scripts", "--no-interaction",
		); err != nil {
			return fmt.Errorf("Drupal scaffold could not stage the project: %w", err)
		}
		devConstraint, err := intent.prepareComposer(stage)
		if err != nil {
			return fmt.Errorf("Drupal scaffold could not prepare the Composer layout: %w", err)
		}
		if err := applyDrupalDrushComposerPolicy(s, appRoot, stage, constraint); err != nil {
			return err
		}
		if err := s.runCommand(appRoot, "composer", "--working-dir="+stage, "require", "--no-update", "drush/drush:"+constraint); err != nil {
			return fmt.Errorf("Drupal scaffold could not declare Drush: %w", err)
		}
		if err := s.runCommand(appRoot, "composer", intent.devArgs(stage, devConstraint)...); err != nil {
			return fmt.Errorf("Drupal scaffold could not declare development tools: %w", err)
		}
		rootHook, err := composerScriptDefined(stage, "post-root-package-install")
		if err != nil {
			return err
		}
		if rootHook {
			if err := s.runCommand(appRoot, "composer", "--working-dir="+stage, "run-script", "post-root-package-install", "--no-interaction"); err != nil {
				return fmt.Errorf("Drupal scaffold could not run the post-root-package-install hook: %w", err)
			}
		}
		if err := s.runCommand(appRoot, "composer", "--working-dir="+stage, "update", "--no-interaction"); err != nil {
			return fmt.Errorf("Drupal scaffold could not install dependencies: %w", err)
		}
		if err := s.runCommand(appRoot, "composer", "--working-dir="+stage, "run-script", "post-create-project-cmd", "--no-interaction"); err != nil {
			return fmt.Errorf("Drupal scaffold could not run the post-create-project hook: %w", err)
		}
		return s.stageDrupalSiteFiles(stage, intent)
	})
	return scaffoldResult(err, streams)
}

func drushConstraintForDrupalMajor(major string) (string, error) {
	policy, known := drupalMajorPolicies[major]
	if !known {
		return drupalSupportedDrushConstraint, nil
	}
	if policy.drushConstraint == "" {
		return "", fmt.Errorf("Drupal %s scaffolding is not supported yet because no Drush constraint is declared", major)
	}
	return policy.drushConstraint, nil
}

func drushConstraintNeedsDevStability(constraint string) bool {
	return strings.Contains(constraint, "@dev")
}

func applyDrupalDrushComposerPolicy(s *scaffold, appRoot string, stage string, constraint string) error {
	if !drushConstraintNeedsDevStability(constraint) {
		return nil
	}
	if err := s.runCommand(appRoot, "composer", "--working-dir="+stage, "config", "minimum-stability", "dev"); err != nil {
		return fmt.Errorf("Drupal scaffold could not set Composer minimum-stability: %w", err)
	}
	if err := s.runCommand(appRoot, "composer", "--working-dir="+stage, "config", "prefer-stable", "true"); err != nil {
		return fmt.Errorf("Drupal scaffold could not set Composer prefer-stable: %w", err)
	}
	return nil
}

func requireDrupalMajorPHP(major string, env map[string]string) error {
	policy, known := drupalMajorPolicies[major]
	if !known || policy.minPHP == "" {
		return nil
	}
	version, err := readPHPMajorMinor(env)
	if err != nil {
		return fmt.Errorf("Drupal %s requires PHP %s or newer: %w", major, policy.minPHP, err)
	}
	ok, err := phpVersionAtLeast(version, policy.minPHP)
	if err != nil {
		return fmt.Errorf("Drupal %s requires PHP %s or newer, but php reported %q", major, policy.minPHP, version)
	}
	if !ok {
		return fmt.Errorf("Drupal %s requires PHP %s or newer (this appserver is PHP %s). Set recipe.options.php to 8.5 or 8.6 in .lando.yml, then retry with lando start", major, policy.minPHP, version)
	}
	return nil
}

func readPHPMajorMinor(env map[string]string) (string, error) {
	binary, err := lookPathIn(env, "php")
	if err != nil {
		return "", fmt.Errorf("php was not found on PATH")
	}
	command := exec.Command(binary, "-r", `echo PHP_MAJOR_VERSION.".".PHP_MINOR_VERSION;`)
	command.Env = environSlice(env)
	var stdout bytes.Buffer
	command.Stdout = &stdout
	if err := command.Run(); err != nil {
		return "", fmt.Errorf("php could not report its version")
	}
	version := strings.TrimSpace(stdout.String())
	if version == "" {
		return "", fmt.Errorf("php reported an empty version")
	}
	return version, nil
}

func phpVersionAtLeast(version string, minimum string) (bool, error) {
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
	fields := strings.Split(strings.TrimSpace(version), ".")
	if len(fields) < 2 {
		return 0, 0, fmt.Errorf("unrecognized PHP version %q", version)
	}
	major, err := strconv.Atoi(fields[0])
	if err != nil {
		return 0, 0, fmt.Errorf("unrecognized PHP version %q", version)
	}
	minor, err := strconv.Atoi(fields[1])
	if err != nil {
		return 0, 0, fmt.Errorf("unrecognized PHP version %q", version)
	}
	return major, minor, nil
}
