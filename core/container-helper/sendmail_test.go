package main

import (
	"bytes"
	"io"
	"net"
	"net/textproto"
	"reflect"
	"strings"
	"testing"
	"time"
)

type smtpTranscript struct {
	commands []string
	message  string
}

// smtpServer answers one mail session. reply overrides the response to a command.
func smtpServer(t *testing.T, extensions []string, reply func(command string) string) (string, string, <-chan smtpTranscript) {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	result := make(chan smtpTranscript, 1)
	go func() {
		conn, err := listener.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		var got smtpTranscript
		defer func() { result <- got }()
		text := textproto.NewConn(conn)
		_ = text.PrintfLine("220 catcher")
		for {
			command, err := text.ReadLine()
			if err != nil {
				return
			}
			got.commands = append(got.commands, command)
			if reply != nil {
				if answer := reply(command); answer != "" {
					_ = text.PrintfLine("%s", answer)
					continue
				}
			}
			switch {
			case strings.HasPrefix(command, "EHLO"):
				_ = text.PrintfLine("250-catcher")
				for _, extension := range extensions {
					_ = text.PrintfLine("250-%s", extension)
				}
				_ = text.PrintfLine("250 HELP")
			case command == "DATA":
				_ = text.PrintfLine("354 go")
				var message bytes.Buffer
				for !bytes.HasSuffix(message.Bytes(), []byte("\r\n.\r\n")) {
					char, err := text.R.ReadByte()
					if err != nil {
						return
					}
					message.WriteByte(char)
				}
				got.message = strings.TrimSuffix(message.String(), ".\r\n")
				_ = text.PrintfLine("250 stored")
			case command == "QUIT":
				_ = text.PrintfLine("221 bye")
				return
			default:
				_ = text.PrintfLine("250 ok")
			}
		}
	}()
	host, port, _ := net.SplitHostPort(listener.Addr().String())
	return host, port, result
}

func sendTestMail(host, port, input string, args ...string) (int, string) {
	var stdout, stderr bytes.Buffer
	env := map[string]string{"ALL_PROXY": "http://127.0.0.1:1", "HTTP_PROXY": "http://127.0.0.1:1"}
	code := dispatch("lando-container-helper", append([]string{"sendmail", "--host", host, "--port", port}, args...), helperIO{strings.NewReader(input), &stdout, &stderr, env})
	return code, stdout.String() + stderr.String()
}

func envelope(got smtpTranscript) []string {
	var lines []string
	for _, command := range got.commands {
		if strings.HasPrefix(command, "MAIL ") || strings.HasPrefix(command, "RCPT ") {
			lines = append(lines, command)
		}
	}
	return lines
}

func TestSendmailEnvelope(t *testing.T) {
	const message = "To: a@example.com\nFrom: app@example.com\nDate: x\n\nhi\n"
	for _, tc := range []struct {
		name  string
		args  []string
		input string
		want  []string
	}{
		{"default sender", []string{"-t", "-i"}, message, []string{"MAIL FROM:<lando@localhost>", "RCPT TO:<a@example.com>"}},
		{"joined sender", []string{"-t", "-i", "-fme@example.com"}, message, []string{"MAIL FROM:<me@example.com>", "RCPT TO:<a@example.com>"}},
		{"separate sender", []string{"-t", "-i", "-f", "me@example.com"}, message, []string{"MAIL FROM:<me@example.com>", "RCPT TO:<a@example.com>"}},
		{"-r sender in a cluster", []string{"-tir", "me@example.com"}, message, []string{"MAIL FROM:<me@example.com>", "RCPT TO:<a@example.com>"}},
		{"sender with a display name", []string{"-t", "-f", "Me <me@example.com>"}, message, []string{"MAIL FROM:<me@example.com>", "RCPT TO:<a@example.com>"}},
		{"local sender", []string{"-t", "-fwww-data"}, message, []string{"MAIL FROM:<www-data@localhost>", "RCPT TO:<a@example.com>"}},
		{"unusable sender", []string{"-t", "-fnot an address"}, message, []string{"MAIL FROM:<lando@localhost>", "RCPT TO:<a@example.com>"}},
		{"null sender", []string{"-t", "-f", "<>"}, message, []string{"MAIL FROM:<>", "RCPT TO:<a@example.com>"}},
		{"arguments join header recipients once", []string{"-t", "b@example.com", "a@example.com"}, message, []string{"MAIL FROM:<lando@localhost>", "RCPT TO:<b@example.com>", "RCPT TO:<a@example.com>"}},
		{"arguments alone ignore headers", []string{"b@example.com"}, message, []string{"MAIL FROM:<lando@localhost>", "RCPT TO:<b@example.com>"}},
		{"operands after --", []string{"--", "-b@example.com"}, message, []string{"MAIL FROM:<lando@localhost>", "RCPT TO:<-b@example.com>"}},
		{"ignored sendmail options", []string{"-bm", "-oi", "-oem", "-odb", "-v", "-N", "never", "-Rhdrs", "-q", "-q5m", "-O", "Timeout=1", "-C", "/x", "-X/y", "-t"}, message, []string{"MAIL FROM:<lando@localhost>", "RCPT TO:<a@example.com>"}},
		{"folded To, Cc, and Bcc", []string{"-t"}, "TO: a@example.com,\n\tB <b@example.com>\ncc: c@example.com\r\nBcc:\r\n d@example.com\r\n\r\nTo: body@example.com\n", []string{"MAIL FROM:<lando@localhost>", "RCPT TO:<a@example.com>", "RCPT TO:<b@example.com>", "RCPT TO:<c@example.com>", "RCPT TO:<d@example.com>"}},
		{"local user header", []string{"-t"}, "To: root\n\n", []string{"MAIL FROM:<lando@localhost>", "RCPT TO:<root@localhost>"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			host, port, result := smtpServer(t, nil, nil)
			if code, output := sendTestMail(host, port, tc.input, tc.args...); code != 0 || output != "" {
				t.Fatalf("code=%d output=%q", code, output)
			}
			if got := envelope(<-result); !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("envelope=%q", got)
			}
		})
	}
}

func TestSendmailMessageBytes(t *testing.T) {
	const head = "To: a@example.com\r\nFrom: app@example.com\r\nDate: x\r\n"
	for _, tc := range []struct{ name, flag, input, want string }{
		{"line endings become CRLF", "-i", "To: a@example.com\nFrom: app@example.com\r\nDate: x\r\r\n\none\r\ntwo\nthree", head + "\r\none\r\ntwo\r\nthree\r\n"},
		{"dots are stuffed with -i", "-i", head + "\n.\n..a\nend\n", head + "\r\n..\r\n...a\r\nend\r\n"},
		{"-oi also keeps a single dot", "-oi", head + "\n.\nend\n", head + "\r\n..\r\nend\r\n"},
		{"a single dot ends the message without -i", "-v", head + "\none\n.\nend\n", head + "\r\none\r\n"},
		{"Bcc is stripped with its folded lines", "-i", "Bcc: x@example.com,\n y@example.com\n" + head + "bCC: z@example.com\nSubject: s\n\nBcc: body\n", head + "Subject: s\r\n\r\nBcc: body\r\n"},
		{"body bytes survive", "-i", head + "\nh\u00e9 \xe9\x00\n", head + "\r\nh\u00e9 \xe9\x00\r\n"},
		{"a line that is not a header starts the body", "-i", head + "oops\nX-Late: 1\n\nhi\n", head + "\r\noops\r\nX-Late: 1\r\n\r\nhi\r\n"},
		{"headers without a body", "-i", head, head + "\r\n"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			host, port, result := smtpServer(t, nil, nil)
			if code, output := sendTestMail(host, port, tc.input, "-t", tc.flag); code != 0 || output != "" {
				t.Fatalf("code=%d output=%q", code, output)
			}
			if got := (<-result).message; got != tc.want {
				t.Fatalf("message=%q\nwant    %q", got, tc.want)
			}
		})
	}
}

func TestSendmailAddsOnlyMissingFromAndDate(t *testing.T) {
	for _, tc := range []struct {
		name, input, from, rest string
		args                    []string
	}{
		{"default sender", "Subject: s\n\nhi\n", "From: lando@localhost", "Subject: s\r\n\r\nhi\r\n", nil},
		{"envelope sender", "Subject: s\n\nhi\n", "From: me@example.com", "Subject: s\r\n\r\nhi\r\n", []string{"-fme@example.com", "-F", "My App"}},
		{"message without headers", "just text\n", "From: lando@localhost", "\r\njust text\r\n", nil},
		{"empty message", "", "From: lando@localhost", "\r\n", nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			host, port, result := smtpServer(t, nil, nil)
			if code, output := sendTestMail(host, port, tc.input, append(tc.args, "a@example.com")...); code != 0 {
				t.Fatalf("code=%d output=%q", code, output)
			}
			lines := strings.SplitN((<-result).message, "\r\n", 3)
			if lines[0] != tc.from || lines[2] != tc.rest {
				t.Fatalf("message=%q", lines)
			}
			if _, err := time.Parse(time.RFC1123Z, strings.TrimPrefix(lines[1], "Date: ")); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestSendmailUsesOfferedExtensionsOnly(t *testing.T) {
	for _, tc := range []struct {
		offered []string
		want    string
	}{
		{nil, "MAIL FROM:<lando@localhost>"},
		{[]string{"8BITMIME", "SMTPUTF8"}, "MAIL FROM:<lando@localhost> BODY=8BITMIME SMTPUTF8"},
	} {
		host, port, result := smtpServer(t, tc.offered, nil)
		if code, output := sendTestMail(host, port, "To: d\u00f6rte@b\u00fccher.example\n\n", "-t"); code != 0 {
			t.Fatalf("code=%d output=%q", code, output)
		}
		if got := envelope(<-result); !reflect.DeepEqual(got, []string{tc.want, "RCPT TO:<d\u00f6rte@b\u00fccher.example>"}) {
			t.Fatalf("envelope=%q", got)
		}
	}
}

func TestMailAddresses(t *testing.T) {
	for _, tc := range []struct {
		name  string
		lists []string
		want  []string
	}{
		{"quoted names, comments, and groups", []string{`"Doe, Jane" <jane@x.test>, bob@x.test (Bob, ops), Team: a@x.test, b@x.test;`}, []string{"jane@x.test", "bob@x.test", "a@x.test", "b@x.test"}},
		{"quoted local part", []string{`"john doe"@x.test`}, []string{`"john doe"@x.test`}},
		{"missing closing quote", []string{`"Jane <jane@x.test>, bob@x.test`}, []string{"jane@x.test", "bob@x.test"}},
		{"missing closing bracket", []string{"Jane <jane@x.test, Bob <bob@x.test>"}, []string{"jane@x.test", "bob@x.test"}},
		{"unquoted punctuation in a name", []string{"Jane [ops] (boss <jane@x.test>"}, []string{"jane@x.test"}},
		{"unquoted last, first", []string{"Doe, Jane <jane@x.test>"}, []string{"jane@x.test"}},
		{"non-ASCII name and address", []string{"J\u00e9r\u00f4me <j\u00e9@b\u00fccher.test>"}, []string{"j\u00e9@b\u00fccher.test"}},
		{"invalid UTF-8 name", []string{"J\xe9r\xf4me <jerome@x.test>"}, []string{"jerome@x.test"}},
		{"invalid UTF-8 address", []string{"j\xe9@x.test, a@x.test"}, []string{"j?@x.test", "a@x.test"}},
		{"duplicates across lists", []string{"a@x.test, b@x.test", "A <a@x.test>", `"broken <b@x.test>`}, []string{"a@x.test", "b@x.test"}},
		{"bare words alone", []string{"root, www-data"}, []string{"root@localhost", "www-data@localhost"}},
		{"bare word beside an address", []string{"root", "a@x.test"}, []string{"a@x.test"}},
		{"nothing usable", []string{"undisclosed-recipients:;", "not an address", "@x.test", "<>", ""}, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := mailAddresses(tc.lists); !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("got=%q", got)
			}
		})
	}
}

func TestSendmailFailures(t *testing.T) {
	const secret = "To: secret@example.com\nSubject: private\n\nprivate\n"
	refuse := func(prefix, answer string) func(string) string {
		return func(command string) string {
			if strings.HasPrefix(command, prefix) {
				return answer
			}
			return ""
		}
	}
	for _, tc := range []struct {
		name  string
		reply func(string) string
		input string
		args  []string
		code  int
		says  string
	}{
		{"temporary refusal", refuse("MAIL", "451 secret@example.com later"), secret, []string{"-t"}, 75, "SMTP 451"},
		{"permanent refusal", refuse("DATA", "554 secret@example.com no"), secret, []string{"-t"}, 69, "SMTP 554"},
		{"every recipient refused", refuse("RCPT", "553 secret@example.com bad"), secret, []string{"-t"}, 69, "SMTP 553"},
		{"no recipient in headers", nil, "Subject: private\n\nprivate\n", []string{"-t"}, 65, "no recipient address"},
		{"no recipient at all", nil, secret, nil, 65, "no recipient address"},
		{"-bs", nil, secret, []string{"-bs"}, 64, "-bm"},
		{"unknown option", nil, secret, []string{"--secret@example.com"}, 64, "unknown option"},
		{"missing value", nil, secret, []string{"-t", "-f"}, 64, "-f needs a value"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			host, port, _ := smtpServer(t, nil, tc.reply)
			code, output := sendTestMail(host, port, tc.input, tc.args...)
			if code != tc.code || !strings.Contains(output, tc.says) || !strings.Contains(output, net.JoinHostPort(host, port)) || strings.Count(output, "\n") != 1 {
				t.Fatalf("code=%d output=%q", code, output)
			}
			if strings.Contains(output, "secret") || strings.Contains(output, "private") {
				t.Fatalf("output leaks mail content: %q", output)
			}
		})
	}
	for _, args := range [][]string{{"-t"}, {"--host", "inbox"}, {"--host", "inbox", "--port", "0"}, {"--host", "inbox", "--port", "70000"}, {"--host"}} {
		var stderr bytes.Buffer
		if code := runSendmail(args, helperIO{stdin: strings.NewReader(""), stderr: &stderr}); code != 64 {
			t.Fatalf("args=%q code=%d %q", args, code, stderr.String())
		}
	}
}

func TestSendmailDeliversToAcceptedRecipients(t *testing.T) {
	host, port, result := smtpServer(t, nil, func(command string) string {
		if strings.Contains(command, "bad@") {
			return "553 bad@example.com"
		}
		return ""
	})
	code, output := sendTestMail(host, port, "To: bad@example.com, good@example.com\n\nhi\n", "-t")
	if code != 0 || !strings.Contains(output, "refused 1 of its 2 recipient addresses") || strings.Contains(output, "@") {
		t.Fatalf("code=%d output=%q", code, output)
	}
	if got := (<-result).message; !strings.HasSuffix(got, "\r\nhi\r\n") {
		t.Fatalf("message=%q", got)
	}
}

func TestSendmailIsBounded(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	host, port, _ := net.SplitHostPort(listener.Addr().String())
	send := func() (int, string) {
		var stderr bytes.Buffer
		code := runSendmailWithin([]string{"--host", host, "--port", port, "a@example.com"}, helperIO{strings.NewReader("hi\n"), io.Discard, &stderr, nil}, time.Second, 50*time.Millisecond)
		return code, stderr.String()
	}
	// The listener's backlog completes the connection, but nothing ever greets.
	if code, output := send(); code != 75 || !strings.Contains(output, "timed out") {
		t.Fatalf("silent server: code=%d output=%q", code, output)
	}
	_ = listener.Close()
	if code, output := send(); code != 75 || !strings.Contains(output, "connection refused") || !strings.Contains(output, "lando start") {
		t.Fatalf("stopped server: code=%d output=%q", code, output)
	}
}
