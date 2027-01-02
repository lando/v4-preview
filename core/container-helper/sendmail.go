package main

import (
	"bufio"
	"bytes"
	"errors"
	"fmt"
	"io"
	"net"
	"net/mail"
	"net/smtp"
	"net/textproto"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

const (
	sendmailCommand       = "sendmail"
	sendmailUsage         = "lando-sendmail sendmail --host <host> --port <port> [-t] [-i] [-f <sender>] [<recipient>...]"
	sendmailDefaultSender = "lando@localhost"

	// A caller is often a web request, so a mail service that is stopped or stuck must not hold it.
	sendmailConnectTimeout = 5 * time.Second
	sendmailDeadline       = 20 * time.Second

	exitUsage       = 64
	exitDataError   = 65
	exitUnavailable = 69
	exitTempFailure = 75
)

// mailFailure is the one line a caller sees. It never carries an address, a
// message, or the server's reply text, which can quote either.
type mailFailure struct {
	code   int
	reason string
	remedy string
}

type sendmailRequest struct {
	target        string
	sender        string
	recipients    []string // address lists, as passed
	headerTargets bool
	ignoreDots    bool
}

func runSendmail(args []string, streams helperIO) int {
	return runSendmailWithin(args, streams, sendmailConnectTimeout, sendmailDeadline)
}

func runSendmailWithin(args []string, streams helperIO, connect, deadline time.Duration) int {
	request, failure := parseSendmailArgs(args)
	if failure == nil {
		failure = sendMail(request, streams, connect, deadline)
	}
	if failure == nil {
		return 0
	}
	fmt.Fprintf(streams.stderr, "Lando could not send this mail to %s: %s. %s\n", request.target, failure.reason, failure.remedy)
	return failure.code
}

// sendmail's one-letter options, by how they take a value. Options can be
// clustered, as in -ti. Those without a meaning here are accepted and ignored.
const (
	sendmailFlags        = "GimntUv"
	sendmailJoinedValues = "Abdeq"          // -q5m
	sendmailValues       = "BCFfhLNOopRrVX" // -fvalue or -f value
)

func parseSendmailArgs(args []string) (sendmailRequest, *mailFailure) {
	request := sendmailRequest{target: "the mail service", sender: sendmailDefaultSender}
	problem := ""
	options := make(map[string]string)
	set := func(name, value string) {
		switch {
		case name == "-r":
			name = "-f"
		case name == "-o" && value == "i":
			name = "-i"
		}
		options[name] = value
	}
	for len(args) > 0 {
		arg := args[0]
		args = args[1:]
		needsValue := ""
		switch {
		case arg == "--":
			request.recipients = append(request.recipients, args...)
			args = nil
		case arg == "--host" || arg == "--port":
			needsValue = arg
		case strings.HasPrefix(arg, "--"):
			problem = "it was called with an unknown option"
		case len(arg) < 2 || arg[0] != '-':
			request.recipients = append(request.recipients, arg)
		default:
			for letters := arg[1:]; letters != ""; {
				letter, rest := letters[:1], letters[1:]
				letters = ""
				switch {
				case strings.Contains(sendmailFlags, letter):
					set("-"+letter, "")
					letters = rest
				case strings.Contains(sendmailValues, letter) && rest == "":
					needsValue = "-" + letter
				case strings.Contains(sendmailValues+sendmailJoinedValues, letter):
					set("-"+letter, rest)
				default:
					problem = "it was called with an unknown option"
				}
			}
		}
		if needsValue != "" && len(args) == 0 {
			problem = "option " + needsValue + " needs a value"
		} else if needsValue != "" {
			set(needsValue, args[0])
			args = args[1:]
		}
	}
	if mode, found := options["-b"]; found && mode != "m" {
		problem = "it only delivers a message from standard input, so -b modes other than -bm are not supported"
	}
	port, err := strconv.ParseUint(options["--port"], 10, 16)
	if options["--host"] != "" && err == nil && port > 0 {
		request.target = net.JoinHostPort(options["--host"], options["--port"])
	} else if problem == "" {
		problem = "it needs --host and a --port from 1 to 65535"
	}
	if problem != "" {
		return request, &mailFailure{exitUsage, problem, "Usage: " + sendmailUsage}
	}
	_, request.headerTargets = options["-t"]
	_, request.ignoreDots = options["-i"]
	if sender, found := options["-f"]; found {
		if sender == "" || sender == "<>" {
			request.sender = "" // the null sender of a bounce
		} else if found := mailAddresses([]string{sender}); len(found) > 0 {
			request.sender = found[0]
		}
	}
	return request, nil
}

func sendMail(request sendmailRequest, streams helperIO, connect, deadline time.Duration) *mailFailure {
	raw, err := readMail(streams.stdin, !request.ignoreDots)
	if err != nil {
		return &mailFailure{exitDataError, "the message could not be read from standard input", "Pass the whole message on standard input."}
	}
	fields, body := splitMail(raw)
	lists := request.recipients
	for _, field := range fields {
		if request.headerTargets && (field.name == "to" || field.name == "cc" || field.name == "bcc") {
			lists = append(lists, field.value)
		}
	}
	recipients := mailAddresses(lists)
	if len(recipients) == 0 {
		return &mailFailure{exitDataError, "it has no recipient address", "Put a valid address in its To, Cc, or Bcc header and pass -t, or pass the address as an argument."}
	}
	refused, failure := deliverMail(request, recipients, renderMail(request, fields, body), connect, deadline)
	if failure == nil && refused > 0 {
		fmt.Fprintf(streams.stderr, "Lando sent this mail to %s, which refused %d of its %d recipient addresses. Check the addresses in the message.\n", request.target, refused, len(recipients))
	}
	return failure
}

var (
	// An address inside a list net/mail rejects: what touches an @ between the
	// characters that separate or wrap addresses.
	looseMailAddress = regexp.MustCompile(`[^\x00-\x20\x7f<>()\[\],;:"\\@]+@[^\x00-\x20\x7f<>()\[\],;:"\\@]+`)
	localMailUser    = regexp.MustCompile(`^[\w.-]+$`)
)

// mailAddresses returns the distinct addresses in some address lists. Only when
// there are none do bare words such as "root" count, as users at localhost.
func mailAddresses(lists []string) []string {
	var addresses []string
	add := func(address string) {
		if !slices.Contains(addresses, address) {
			addresses = append(addresses, address)
		}
	}
	for _, list := range lists {
		// Unfold, and let bytes in another encoding cost one character, not the mail.
		list = strings.ToValidUTF8(strings.NewReplacer("\r", "", "\n", "").Replace(list), "?")
		parsed, err := mail.ParseAddressList(list)
		if err != nil {
			for _, address := range looseMailAddress.FindAllString(list, -1) {
				add(address)
			}
		}
		for _, entry := range parsed {
			// String restores the quotes that an address like "a b"@example.com needs.
			add(strings.Trim((&mail.Address{Address: entry.Address}).String(), "<>"))
		}
	}
	if len(addresses) == 0 {
		for _, word := range strings.Split(strings.Join(lists, ","), ",") {
			if word = strings.TrimSpace(word); localMailUser.MatchString(word) {
				add(word + "@localhost")
			}
		}
	}
	return addresses
}

// readMail returns the message with CRLF line endings. Unless the caller passed
// -i, a line holding a single dot ends it.
func readMail(input io.Reader, dotEnds bool) ([]byte, error) {
	reader := bufio.NewReader(input)
	var message bytes.Buffer
	for {
		line, err := reader.ReadBytes('\n')
		if err != nil && err != io.EOF {
			return nil, err
		}
		if len(line) > 0 {
			text := bytes.TrimRight(bytes.TrimSuffix(line, []byte("\n")), "\r")
			if dotEnds && string(text) == "." {
				return message.Bytes(), nil
			}
			message.Write(text)
			message.WriteString("\r\n")
		}
		if err == io.EOF {
			return message.Bytes(), nil
		}
	}
}

// A header field with its folded lines.
var mailFieldPattern = regexp.MustCompile(`^([!-9;-~]+)[ \t]*:(.*\r\n(?:[ \t].*\r\n)*)`)

type mailField struct{ raw, name, value string }

// splitMail separates the header block from the body. As in sendmail, the first
// line that is not a header field starts the body, even without a blank line:
// servers refuse a message whose header block holds anything else.
func splitMail(raw []byte) (fields []mailField, body []byte) {
	for {
		match := mailFieldPattern.FindSubmatch(raw)
		if match == nil {
			return fields, bytes.TrimPrefix(raw, []byte("\r\n"))
		}
		fields = append(fields, mailField{string(match[0]), strings.ToLower(string(match[1])), string(match[2])})
		raw = raw[len(match[0]):]
	}
}

// renderMail drops Bcc and adds the From and Date fields that RFC 5322 requires
// and PHP's mail() omits. Everything else stays as the author wrote it.
func renderMail(request sendmailRequest, fields []mailField, body []byte) []byte {
	var kept bytes.Buffer
	present := make(map[string]bool)
	for _, field := range fields {
		present[field.name] = true
		if field.name != "bcc" {
			kept.WriteString(field.raw)
		}
	}
	var message bytes.Buffer
	if !present["from"] {
		sender := request.sender
		if sender == "" {
			sender = sendmailDefaultSender
		}
		message.WriteString("From: " + sender + "\r\n")
	}
	if !present["date"] {
		message.WriteString("Date: " + time.Now().Format(time.RFC1123Z) + "\r\n")
	}
	message.Write(kept.Bytes())
	message.WriteString("\r\n")
	message.Write(body)
	return message.Bytes()
}

// deliverMail speaks plain SMTP. It succeeds when the server accepts the message
// for at least one recipient, and returns how many recipients it refused.
func deliverMail(request sendmailRequest, recipients []string, message []byte, connect, deadline time.Duration) (int, *mailFailure) {
	end := time.Now().Add(deadline)
	conn, err := (&net.Dialer{Timeout: connect}).Dial("tcp", request.target)
	if err != nil {
		return 0, smtpFailure(err)
	}
	defer conn.Close()
	_ = conn.SetDeadline(end)
	client, err := smtp.NewClient(conn, "")
	if err != nil {
		return 0, smtpFailure(err)
	}
	if err := client.Mail(request.sender); err != nil {
		return 0, smtpFailure(err)
	}
	refused := 0
	for _, recipient := range recipients {
		if err = client.Rcpt(recipient); err == nil {
			continue
		}
		var reply *textproto.Error
		if refused++; !errors.As(err, &reply) || refused == len(recipients) {
			return 0, smtpFailure(err)
		}
	}
	writer, err := client.Data()
	if err != nil {
		return 0, smtpFailure(err)
	}
	_, err = writer.Write(message)
	if err = errors.Join(err, writer.Close()); err != nil {
		return 0, smtpFailure(err)
	}
	// The server owns the message now, so a slow goodbye is not a failure.
	_ = conn.SetDeadline(time.Now().Add(time.Second))
	_ = client.Quit()
	return refused, nil
}

func smtpFailure(err error) *mailFailure {
	var reply *textproto.Error
	if errors.As(err, &reply) {
		if reply.Code >= 400 && reply.Code < 500 {
			return &mailFailure{exitTempFailure, fmt.Sprintf("it refused the mail for now (SMTP %d)", reply.Code), "Try again, and check the mail service with `lando logs` if it keeps failing."}
		}
		return &mailFailure{exitUnavailable, fmt.Sprintf("it refused the mail (SMTP %d)", reply.Code), "Check the sender and recipient addresses, then the mail service with `lando logs`."}
	}
	reason := probeNetworkError(err)
	if reason == "request failed" {
		reason = "it hung up or did not answer as a mail server"
	}
	return &mailFailure{exitTempFailure, reason, "Run `lando start` to start the mail service, then send the mail again."}
}
