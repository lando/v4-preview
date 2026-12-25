package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"regexp"
	"time"
)

// The sidecar's entrypoint and `schedule:run` invoke these argv shapes through
// the mounted lando-scheduler link; plugins/schedule/src/scheduler-argv.ts
// writes them.
const (
	scheduleServeUsage = "lando-scheduler schedule-serve --state <abs dir> --zone <IANA zone> --job <json> [--job <json>]..."
	scheduleRunUsage   = "lando-scheduler schedule-run --state <abs dir> --job <name> -- <argv...>"
)

var scheduleJobNamePattern = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9_-]*$`)

type scheduleJob struct {
	name    string
	timing  scheduleTiming
	overlap scheduleOverlap
	// argv is the job's command: `sh -c <run>` for a string run.
	argv []string
}

type scheduleServeOptions struct {
	state string
	zone  string
	jobs  []scheduleJob
}

type scheduleRunOptions struct {
	state string
	job   string
	argv  []string
}

var errScheduleArgv = errors.New("invalid arguments")

// scheduleJobInput is the strict job JSON: every key required, no others.
type scheduleJobInput struct {
	Name     *string         `json:"name"`
	Schedule *string         `json:"schedule"`
	Run      json.RawMessage `json:"run"`
	Overlap  *string         `json:"overlap"`
}

func parseScheduleServeArgs(args []string) (scheduleServeOptions, error) {
	options := scheduleServeOptions{}
	var jobTexts []string
	for index := 0; index < len(args); index += 2 {
		if index+1 >= len(args) {
			return options, fmt.Errorf("%w: %s needs a value", errScheduleArgv, args[index])
		}
		value := args[index+1]
		switch args[index] {
		case "--state":
			if options.state != "" || !filepath.IsAbs(value) || filepath.Clean(value) != value {
				return options, fmt.Errorf("%w: --state must be given once as a clean absolute path", errScheduleArgv)
			}
			options.state = value
		case "--zone":
			if options.zone != "" || value == "" {
				return options, fmt.Errorf("%w: --zone must be given once", errScheduleArgv)
			}
			options.zone = value
		case "--job":
			jobTexts = append(jobTexts, value)
		default:
			return options, fmt.Errorf("%w: unknown argument %q", errScheduleArgv, args[index])
		}
	}
	if options.state == "" || options.zone == "" || len(jobTexts) == 0 {
		return options, fmt.Errorf("%w: usage: %s", errScheduleArgv, scheduleServeUsage)
	}
	zone, err := loadScheduleZone(options.zone)
	if err != nil {
		return options, fmt.Errorf("time zone %w", err)
	}
	seen := map[string]bool{}
	for index, text := range jobTexts {
		job, err := parseScheduleJob(text, zone)
		if err != nil {
			return options, fmt.Errorf("job %d is not valid (%w); run \"lando restart\" so the scheduler gets the current job table", index+1, err)
		}
		if seen[job.name] {
			return options, fmt.Errorf("job name %s is used twice", job.name)
		}
		seen[job.name] = true
		options.jobs = append(options.jobs, job)
	}
	return options, nil
}

func parseScheduleJob(text string, zone *time.Location) (scheduleJob, error) {
	var input scheduleJobInput
	if err := decodeScheduleJSON([]byte(text), &input); err != nil {
		return scheduleJob{}, err
	}
	if input.Name == nil || input.Schedule == nil || input.Run == nil || input.Overlap == nil {
		return scheduleJob{}, errors.New("name, schedule, run, and overlap are all required")
	}
	if !scheduleJobNamePattern.MatchString(*input.Name) {
		return scheduleJob{}, fmt.Errorf("name %q must start with a letter and use only letters, digits, underscores, and hyphens", *input.Name)
	}
	cron, err := parseScheduleCron(*input.Schedule)
	if err != nil {
		return scheduleJob{}, fmt.Errorf("schedule %q: %w", *input.Schedule, err)
	}
	overlap := scheduleOverlap(*input.Overlap)
	if overlap != scheduleOverlapSkip && overlap != scheduleOverlapAllow {
		return scheduleJob{}, fmt.Errorf("overlap %q must be skip or allow", *input.Overlap)
	}
	argv, err := parseScheduleRun(input.Run)
	if err != nil {
		return scheduleJob{}, err
	}
	return scheduleJob{name: *input.Name, timing: scheduleTiming{cron: cron, zone: zone}, overlap: overlap, argv: argv}, nil
}

// parseScheduleRun accepts a non-empty string, run as `sh -c`, or an argv
// array whose first element is non-empty; the SDK rejects the same empty forms.
func parseScheduleRun(raw json.RawMessage) ([]string, error) {
	var shell string
	if err := json.Unmarshal(raw, &shell); err == nil {
		if shell == "" {
			return nil, errors.New("run is empty")
		}
		return []string{"sh", "-c", shell}, nil
	}
	var argv []string
	if err := json.Unmarshal(raw, &argv); err != nil || argv == nil {
		return nil, errors.New("run must be a string or an array of strings")
	}
	if len(argv) == 0 || argv[0] == "" {
		return nil, errors.New("run must name a program")
	}
	return argv, nil
}

func parseScheduleRunArgs(args []string) (scheduleRunOptions, error) {
	if len(args) < 6 || args[0] != "--state" || args[2] != "--job" || args[4] != "--" || args[5] == "" {
		return scheduleRunOptions{}, errScheduleArgv
	}
	state, job := args[1], args[3]
	if !filepath.IsAbs(state) || filepath.Clean(state) != state || !scheduleJobNamePattern.MatchString(job) {
		return scheduleRunOptions{}, errScheduleArgv
	}
	return scheduleRunOptions{state: state, job: job, argv: args[5:]}, nil
}
