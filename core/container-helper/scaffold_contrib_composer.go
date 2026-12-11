package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

type contribComposerManifest struct {
	Name       string            `json:"name"`
	Require    map[string]string `json:"require"`
	RequireDev map[string]string `json:"require-dev"`
}

func readContribComposer(root string) (contribComposerManifest, error) {
	var manifest contribComposerManifest
	path := filepath.Join(root, "composer.json")
	data, err := os.ReadFile(path)
	if err != nil {
		return manifest, err
	}
	if err := json.Unmarshal(data, &manifest); err != nil {
		return manifest, fmt.Errorf("Could not read %s: %w", path, err)
	}
	return manifest, nil
}

func (o drupalContribOptions) readExtensionComposer() (contribComposerManifest, error) {
	extension, err := readContribComposer(o.extensionPath("custom"))
	if errors.Is(err, fs.ErrNotExist) {
		return contribComposerManifest{}, nil
	}
	return extension, err
}

func (s *scaffold) contribComposerEdit(dir, step string, dev bool, packages []string) error {
	if len(packages) == 0 {
		return nil
	}
	sort.Strings(packages)
	args := []string{"--working-dir=" + dir, step}
	if dev {
		args = append(args, "--dev")
	}
	args = append(args, "--no-update", "--no-interaction")
	return s.contribComposer(dir, step, append(args, packages...))
}

func (s *scaffold) contribComposer(dir, step string, args []string) error {
	if err := s.runCommand(dir, "composer", args...); err != nil {
		return fmt.Errorf("Drupal contrib sync: Composer %s failed; fix the Composer error, then rerun lando drupal-contrib-sync: %w", step, err)
	}
	return nil
}

func stageDrupalContrib(s *scaffold, manifest *scaffoldManifest, o drupalContribOptions) error {
	stage := s.stageDir
	if err := s.contribComposer(s.appRoot, "create-project", []string{"create-project", "--no-install", "--no-scripts", "--no-interaction",
		"drupal/recommended-project:" + o.constraint, stage}); err != nil {
		return err
	}
	if !isRegularFile(filepath.Join(stage, "composer.json")) {
		return errors.New("Drupal contrib sync did not stage a composer.json.")
	}
	site, err := readContribComposer(stage)
	if err != nil {
		return err
	}
	extension, err := o.readExtensionComposer()
	if err != nil {
		return err
	}
	// A first build has applied nothing yet: the template's own requirements stay with the site.
	nothingApplied := contribSyncRecord{Version: 1, Require: map[string]string{}, RequireDev: map[string]string{}}
	desired, err := desiredContribRequirements(o.constraint, site, extension, nothingApplied)
	if err != nil {
		return err
	}
	changes := planContribChanges(contribSyncRecord{}, desired, site)
	for _, dev := range []bool{false, true} {
		if err := s.contribComposerEdit(stage, "require", dev, changes.require[dev]); err != nil {
			return err
		}
	}
	if err := applyContribDrushStability(filepath.Join(stage, "composer.json"), desired.Require["drush/drush"]); err != nil {
		return err
	}
	// Resolve the entire staged site before promotion; install uses this lock.
	if err := s.contribComposer(s.appRoot, "update (resolve the site dependencies)", []string{"--working-dir=" + stage, "update",
		"--no-install", "--no-scripts", "--no-plugins", "--no-interaction"}); err != nil {
		return err
	}
	applied, err := json.Marshal(desired)
	if err != nil {
		return err
	}
	manifest.Applied = applied
	return nil
}

func (manifest contribComposerManifest) bucket(dev bool) map[string]string {
	if dev {
		return manifest.RequireDev
	}
	return manifest.Require
}

func (manifest contribComposerManifest) declares(name string) bool {
	for _, bucket := range []map[string]string{manifest.Require, manifest.RequireDev} {
		for declared := range bucket {
			if strings.EqualFold(declared, name) {
				return true
			}
		}
	}
	return false
}

// desiredContribRequirements is the managed set: core at the constraint, the
// extension's own requirements, and Drush and Coder where the extension names
// neither. A package the site already declares without the previous sync
// having added it belongs to the site, as the recommended project's own
// requirements and anything added with lando composer do, and keeps its
// constraint. Without a valid previous record nothing proves who added a
// package, so the extension's requirements win.
func desiredContribRequirements(constraint string, site, extension contribComposerManifest, previous contribSyncRecord) (contribSyncRecord, error) {
	desired := contribSyncRecord{
		Version:    1,
		Require:    map[string]string{"drupal/core-recommended": constraint},
		RequireDev: map[string]string{"drupal/core-dev": constraint},
	}
	for _, name := range []string{"drupal/core-composer-scaffold", "drupal/core-project-message"} {
		if _, declared := site.Require[name]; declared {
			desired.Require[name] = constraint
		}
	}
	seen := make(map[string]bool)
	for _, dev := range []bool{false, true} {
		for name, version := range extension.bucket(dev) {
			key := strings.ToLower(name)
			if skipContribDependency(key, extension.Name) || seen[key] {
				continue
			}
			if !contribPackagePattern.MatchString(name) {
				return contribSyncRecord{}, fmt.Errorf("Invalid Composer package name in the extension's dependencies: %q", name)
			}
			seen[key] = true
			if previous.Version == 1 && site.declares(key) && !previous.manages(key) {
				continue
			}
			desired.bucket(dev)[key] = version
		}
	}
	for name, dev := range map[string]bool{"drush/drush": false, "drupal/coder": true} {
		if seen[name] || previous.Version == 1 && site.declares(name) && !previous.manages(name) {
			continue
		}
		version := "*"
		if name == "drush/drush" {
			version = contribDrushConstraint(constraint)
		}
		desired.bucket(dev)[name] = version
	}
	return desired, nil
}

const contribDrushDrupal12Constraint = "^14@dev"

// contribDrushByDrupalMajor is the managed Drush constraint for each Drupal
// major the recipe's drupal option can select. A 12-only core constraint uses
// ^14@dev; Drush 13 cannot install on Drupal 12 because of symfony/yaml.
var contribDrushByDrupalMajor = []struct {
	major      int
	constraint string
}{
	{10, drupalDrushConstraint},
	{11, drupalDrushConstraint},
	{12, contribDrushDrupal12Constraint},
}

func contribDrushConstraint(core string) string {
	var drush string
	for _, entry := range contribDrushByDrupalMajor {
		if !contribCoreAllowsMajor(core, entry.major) {
			continue
		}
		if entry.major < 12 {
			// Mixed 11+12 keeps the Drupal 11 pin so site:install still works.
			return entry.constraint
		}
		drush = entry.constraint
	}
	if drush == "" {
		return "*"
	}
	return drush
}

func contribComposerNeedsDevStability(drush string) bool {
	return drush == contribDrushDrupal12Constraint
}

func contribComposerHasDevStability(path string) (bool, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return false, err
	}
	var fields struct {
		MinimumStability string `json:"minimum-stability"`
		PreferStable     bool   `json:"prefer-stable"`
	}
	if err := json.Unmarshal(data, &fields); err != nil {
		return false, fmt.Errorf("Could not read %s: %w", path, err)
	}
	return fields.MinimumStability == "dev" && fields.PreferStable, nil
}

func applyContribDrushStability(path, drush string) error {
	if !contribComposerNeedsDevStability(drush) {
		return nil
	}
	return setContribComposerDevStability(path)
}

func setContribComposerDevStability(path string) error {
	data, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(data, &fields); err != nil {
		return fmt.Errorf("Could not read %s: %w", path, err)
	}
	dev, err := json.Marshal("dev")
	if err != nil {
		return err
	}
	prefer, err := json.Marshal(true)
	if err != nil {
		return err
	}
	fields["minimum-stability"] = dev
	fields["prefer-stable"] = prefer
	output, err := json.MarshalIndent(fields, "", "    ")
	if err != nil {
		return err
	}
	return replaceFileAtomically(path, append(output, '\n'))
}

func contribCoreAllowsMajor(constraint string, major int) bool {
	constraint = strings.TrimSpace(constraint)
	if constraint == "" || constraint == "*" {
		return true
	}
	for _, clause := range strings.Split(constraint, "||") {
		low, high := contribClauseMajorBounds(clause)
		if low <= major && high > major {
			return true
		}
	}
	return false
}

func contribClauseMajorBounds(clause string) (low, high int) {
	low, high = 0, 1000
	clause = strings.TrimSpace(clause)
	if i := strings.IndexByte(clause, '@'); i >= 0 {
		clause = strings.TrimSpace(clause[:i])
	}
	if clause == "" || clause == "*" {
		return
	}
	found := false
	for _, token := range strings.FieldsFunc(clause, contribConstraintSeparator) {
		tokenLow, tokenHigh, ok := contribTokenMajorRange(token)
		if !ok {
			continue
		}
		found = true
		if tokenLow > low {
			low = tokenLow
		}
		if tokenHigh < high {
			high = tokenHigh
		}
	}
	if !found {
		return 0, 1000
	}
	return
}

func contribConstraintSeparator(r rune) bool {
	return r == ',' || r == ' ' || r == '\t'
}

var contribConstraintToken = regexp.MustCompile(`(?i)^(\^|~|>=|<=|>|<|=)?v?(\d+)`)

func contribTokenMajorRange(token string) (low, high int, ok bool) {
	token = strings.TrimSpace(token)
	if token == "*" {
		return 0, 1000, true
	}
	m := contribConstraintToken.FindStringSubmatch(token)
	if m == nil {
		return 0, 0, false
	}
	major, err := strconv.Atoi(m[2])
	if err != nil {
		return 0, 0, false
	}
	switch m[1] {
	case "^", "~", "=", "":
		return major, major + 1, true
	case ">=", ">":
		return major, 1000, true
	case "<":
		return 0, major, true
	case "<=":
		return 0, major + 1, true
	default:
		return 0, 0, false
	}
}

var contribPackagePattern = regexp.MustCompile(`(?i)^[a-z0-9][a-z0-9_.-]*(/[a-z0-9][a-z0-9_.-]*)?$`)

func isManagedContribCore(name string) bool {
	switch name {
	case "drupal/core-recommended", "drupal/core-dev", "drupal/core-composer-scaffold", "drupal/core-project-message":
		return true
	}
	return false
}

func skipContribDependency(name, self string) bool {
	// Platform requirements follow the recipe's PHP choice. The recipe also
	// controls core so maintainers can test versions the extension doesn't declare.
	switch name {
	case "php", "composer-plugin-api", "composer-runtime-api", "drupal/core":
		return true
	}
	return isManagedContribCore(name) || strings.EqualFold(name, self) || strings.HasPrefix(name, "ext-") || strings.HasPrefix(name, "lib-")
}
