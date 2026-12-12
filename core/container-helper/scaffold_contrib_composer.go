package main

import (
	"bytes"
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
const contribDrushMixed12Constraint = "^13.8 || ^14@dev"

// contribDrushConstraint maps a Drupal core constraint to a Drush range.
// Drupal 10 and 11 keep site:install on ^12.5 || ^13.8. Any constraint that
// can select Drupal 12 uses ^14@dev, unioned with ^13.8 when 10 or 11 is
// also allowed, so Composer can still pick Drupal 12. Unparseable OR clauses
// are ignored. A constraint with no parseable 10, 11, or 12 major falls
// back to the 10/11 pin rather than *.
func contribDrushConstraint(core string) string {
	majors, ok := contribCoreKnownMajors(core)
	if !ok || (!majors[10] && !majors[11] && !majors[12]) {
		return drupalDrushConstraint
	}
	if majors[12] {
		if majors[10] || majors[11] {
			return contribDrushMixed12Constraint
		}
		return contribDrushDrupal12Constraint
	}
	return drupalDrushConstraint
}

func contribComposerNeedsDevStability(drush string) bool {
	return strings.Contains(drush, "@dev")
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
	return strings.EqualFold(fields.MinimumStability, "dev"), nil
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
	output := data
	min, hasMin := fields["minimum-stability"]
	if hasMin {
		var minVal string
		if err := json.Unmarshal(min, &minVal); err != nil {
			return fmt.Errorf("Could not read %s: %w", path, err)
		}
		if !strings.EqualFold(minVal, "dev") {
			replaced, err := replaceJSONObjectFieldValue(output, "minimum-stability", `"dev"`)
			if err != nil {
				return fmt.Errorf("Could not update %s: %w", path, err)
			}
			output = replaced
		}
	}
	var add [][2]string
	if !hasMin {
		add = append(add, [2]string{"minimum-stability", `"dev"`})
	}
	if _, ok := fields["prefer-stable"]; !ok {
		add = append(add, [2]string{"prefer-stable", "true"})
	}
	if len(add) > 0 {
		inserted, err := insertJSONObjectFields(output, add)
		if err != nil {
			return fmt.Errorf("Could not update %s: %w", path, err)
		}
		output = inserted
	}
	if bytes.Equal(output, data) {
		return nil
	}
	return replaceFileAtomically(path, output)
}

// replaceJSONObjectFieldValue copies data and replaces one top-level field's
// value, keeping authored key order and original bytes of every other field.
func replaceJSONObjectFieldValue(data []byte, key, valueJSON string) ([]byte, error) {
	dec := json.NewDecoder(bytes.NewReader(data))
	tok, err := dec.Token()
	if err != nil {
		return nil, err
	}
	delim, ok := tok.(json.Delim)
	if !ok || delim != '{' {
		return nil, errors.New("composer.json is not an object")
	}
	for dec.More() {
		keyTok, err := dec.Token()
		if err != nil {
			return nil, err
		}
		name, ok := keyTok.(string)
		if !ok {
			return nil, errors.New("composer.json is not an object")
		}
		if name != key {
			var skip json.RawMessage
			if err := dec.Decode(&skip); err != nil {
				return nil, err
			}
			continue
		}
		i := int(dec.InputOffset())
		for i < len(data) && data[i] != ':' {
			i++
		}
		if i >= len(data) {
			return nil, errors.New("composer.json is not an object")
		}
		i++
		for i < len(data) && (data[i] == ' ' || data[i] == '\t' || data[i] == '\n' || data[i] == '\r') {
			i++
		}
		var skip json.RawMessage
		if err := dec.Decode(&skip); err != nil {
			return nil, err
		}
		end := int(dec.InputOffset())
		var out bytes.Buffer
		out.Grow(len(data) - (end - i) + len(valueJSON))
		out.Write(data[:i])
		out.WriteString(valueJSON)
		out.Write(data[end:])
		return out.Bytes(), nil
	}
	return nil, fmt.Errorf("missing %s", key)
}

// insertJSONObjectFields copies data and inserts missing top-level fields
// before the closing brace, keeping authored key order and original bytes.
func insertJSONObjectFields(data []byte, fields [][2]string) ([]byte, error) {
	dec := json.NewDecoder(bytes.NewReader(data))
	tok, err := dec.Token()
	if err != nil {
		return nil, err
	}
	delim, ok := tok.(json.Delim)
	if !ok || delim != '{' {
		return nil, errors.New("composer.json is not an object")
	}
	empty := !dec.More()
	for dec.More() {
		if _, err := dec.Token(); err != nil {
			return nil, err
		}
		var skip json.RawMessage
		if err := dec.Decode(&skip); err != nil {
			return nil, err
		}
	}
	if _, err := dec.Token(); err != nil {
		return nil, err
	}
	closeBrace := int(dec.InputOffset()) - 1
	if closeBrace < 0 || closeBrace >= len(data) || data[closeBrace] != '}' {
		return nil, errors.New("composer.json is not an object")
	}
	prefix := bytes.TrimRight(data[:closeBrace], " \t\r\n")
	indent := composerJSONIndent(data)
	var out bytes.Buffer
	out.Write(prefix)
	if !empty {
		out.WriteByte(',')
	}
	out.WriteByte('\n')
	for i, field := range fields {
		fmt.Fprintf(&out, "%s%s: %s", indent, strconv.Quote(field[0]), field[1])
		if i < len(fields)-1 {
			out.WriteByte(',')
		}
		out.WriteByte('\n')
	}
	out.WriteByte('}')
	out.Write(data[closeBrace+1:])
	return out.Bytes(), nil
}

func composerJSONIndent(data []byte) string {
	if i := bytes.IndexByte(data, '\n'); i >= 0 {
		j := i + 1
		for j < len(data) && (data[j] == ' ' || data[j] == '\t') {
			j++
		}
		if j > i+1 {
			return string(data[i+1 : j])
		}
	}
	return "    "
}

func contribCoreAllowsMajor(constraint string, major int) bool {
	majors, ok := contribCoreKnownMajors(constraint)
	return ok && majors[major]
}

func contribCoreKnownMajors(constraint string) (map[int]bool, bool) {
	constraint = strings.TrimSpace(constraint)
	majors := map[int]bool{}
	if constraint == "" || constraint == "*" {
		for _, major := range []int{10, 11, 12} {
			majors[major] = true
		}
		return majors, true
	}
	clauses := contribOrClauses(constraint)
	if len(clauses) == 0 {
		return nil, false
	}
	parsed := false
	for _, clause := range clauses {
		low, high, ok := contribClauseMajorBounds(clause)
		if !ok {
			continue
		}
		parsed = true
		for major := 10; major <= 12; major++ {
			if low <= major && high > major {
				majors[major] = true
			}
		}
	}
	if !parsed {
		return nil, false
	}
	return majors, true
}

func contribOrClauses(constraint string) []string {
	var clauses []string
	for _, part := range strings.Split(constraint, "|") {
		part = strings.TrimSpace(part)
		if part != "" {
			clauses = append(clauses, part)
		}
	}
	return clauses
}

func contribClauseMajorBounds(clause string) (low, high int, ok bool) {
	clause = strings.TrimSpace(clause)
	if i := strings.IndexByte(clause, '@'); i >= 0 {
		clause = strings.TrimSpace(clause[:i])
	}
	if clause == "" || clause == "*" {
		return 0, 1000, true
	}
	if m := contribHyphenRange.FindStringSubmatch(clause); m != nil {
		left, errLeft := strconv.Atoi(m[1])
		right, errRight := strconv.Atoi(m[2])
		if errLeft != nil || errRight != nil || right < left {
			return 0, 0, false
		}
		return left, right + 1, true
	}
	low, high = 0, 1000
	found := false
	for _, token := range strings.FieldsFunc(clause, contribConstraintSeparator) {
		if strings.HasPrefix(token, "!=") {
			continue
		}
		tokenLow, tokenHigh, tokenOK := contribTokenMajorRange(token)
		if !tokenOK {
			return 0, 0, false
		}
		found = true
		if tokenLow > low {
			low = tokenLow
		}
		if tokenHigh < high {
			high = tokenHigh
		}
	}
	if !found || low >= high {
		return 0, 0, false
	}
	return low, high, true
}

func contribConstraintSeparator(r rune) bool {
	return r == ',' || r == ' ' || r == '\t'
}

var contribHyphenRange = regexp.MustCompile(`(?i)^v?(\d+)(?:\.\d+)*\s*-\s*v?(\d+)(?:\.\d+)*$`)
var contribConstraintToken = regexp.MustCompile(`(?i)^(\^|~|>=|<=|>|<|=)?v?(\d+)(?:\.\d+)*(?:\.[*x])?(?:-(?:dev|alpha|beta|rc)[0-9.]*)?$`)

func contribTokenMajorRange(token string) (low, high int, ok bool) {
	token = strings.TrimSpace(token)
	if token == "*" {
		return 0, 1000, true
	}
	if strings.EqualFold(token, "dev-main") {
		// core-recommended's main branch is 12.x today; revisit when it is 13.
		return 12, 13, true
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
