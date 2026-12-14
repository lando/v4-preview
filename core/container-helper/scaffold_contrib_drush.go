package main

import (
	"encoding/json"
	"fmt"
	"os"
	"regexp"
	"strconv"
	"strings"
)

const contribDrushMixedConstraint = "^13.8 || " + drupal12DrushConstraint

// contribDrushConstraint maps a Drupal core constraint to a Drush range that
// still ships site:install on every Drupal major the constraint can select. A
// constraint with no parseable Drupal 10, 11, or 12 clause keeps the Drupal 10
// and 11 range.
func contribDrushConstraint(core string) string {
	majors := contribCoreMajors(core)
	switch {
	case majors[12] && (majors[10] || majors[11]):
		return contribDrushMixedConstraint
	case majors[12]:
		return drupal12DrushConstraint
	default:
		return drupalDrushConstraint
	}
}

// contribStabilityEdits returns the Composer config the site needs for its
// managed Drush. A @dev flag reaches only Drush itself, but unreleased Drush
// depends on dev-only packages, so the site needs minimum-stability dev, with
// prefer-stable keeping everything else on stable releases. An authored
// prefer-stable stays as it is.
func contribStabilityEdits(path string, desired contribSyncRecord) ([][2]string, error) {
	drush, managed := desired.Require["drush/drush"]
	if !managed {
		drush = desired.RequireDev["drush/drush"]
	}
	if !strings.Contains(strings.ToLower(drush), "@dev") {
		return nil, nil
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var fields struct {
		MinimumStability *string         `json:"minimum-stability"`
		PreferStable     json.RawMessage `json:"prefer-stable"`
	}
	if err := json.Unmarshal(data, &fields); err != nil {
		return nil, fmt.Errorf("Could not read %s: %w", path, err)
	}
	var edits [][2]string
	if fields.MinimumStability == nil || !strings.EqualFold(*fields.MinimumStability, "dev") {
		edits = append(edits, [2]string{"minimum-stability", "dev"})
	}
	if fields.PreferStable == nil {
		edits = append(edits, [2]string{"prefer-stable", "true"})
	}
	return edits, nil
}

// contribCoreMajors reports which of Drupal 10, 11, and 12 a Composer
// constraint can select. An OR clause it cannot parse selects nothing.
func contribCoreMajors(constraint string) map[int]bool {
	majors := map[int]bool{}
	constraint = contribStabilityFlag.ReplaceAllString(constraint, "")
	for _, clause := range strings.Split(contribOperatorSpace.ReplaceAllString(constraint, "$1"), "|") {
		clause = strings.TrimSpace(clause)
		if clause == "" {
			continue
		}
		low, high, ok := contribClauseMajorBounds(clause)
		if !ok {
			continue
		}
		for major := 10; major <= 12; major++ {
			if low <= major && major < high {
				majors[major] = true
			}
		}
	}
	return majors
}

// contribClauseMajorBounds returns the half-open range of majors one AND
// clause can select. != tokens never narrow a clause to fewer majors.
func contribClauseMajorBounds(clause string) (low, high int, ok bool) {
	if m := contribHyphenRange.FindStringSubmatch(clause); m != nil {
		left, _ := strconv.Atoi(m[1])
		right, _ := strconv.Atoi(m[3])
		if right < left {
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
		low, high = max(low, tokenLow), min(high, tokenHigh)
	}
	if !found || low >= high {
		return 0, 0, false
	}
	return low, high, true
}

func contribConstraintSeparator(r rune) bool {
	return r == ',' || r == ' ' || r == '\t'
}

const contribVersion = `v?(\d+)((?:\.\d+)*)(?:\.[*x])?(?:-(?:dev|alpha|beta|rc)[0-9.]*)?`

var contribStabilityFlag = regexp.MustCompile(`(?i)@(?:dev|alpha|beta|rc|stable)\b`)
var contribOperatorSpace = regexp.MustCompile(`([<>=!^~])\s+`)
var contribHyphenRange = regexp.MustCompile(`(?i)^` + contribVersion + `\s*-\s*` + contribVersion + `$`)
var contribConstraintToken = regexp.MustCompile(`(?i)^(\^|~|>=|<=|>|<|==?)?` + contribVersion + `$`)

func contribTokenMajorRange(token string) (low, high int, ok bool) {
	if token == "*" {
		return 0, 1000, true
	}
	if strings.EqualFold(token, "dev-main") {
		// drupal/core aliases its main branch to 12.x-dev.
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
	case ">=", ">":
		return major, 1000, true
	case "<":
		// <12 and <12.0 stop before Drupal 12; <12.1 still allows 12.0.
		if strings.Trim(m[3], ".0") == "" {
			return 0, major, true
		}
		return 0, major + 1, true
	case "<=":
		return 0, major + 1, true
	default:
		return major, major + 1, true
	}
}
