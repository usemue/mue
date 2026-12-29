// B1 driver: sentry-go (MIT) v0.50.0, pinned by go.mod/go.sum. Contract in test/telemetry-mock.ts.
package main

import (
	"errors"
	"fmt"
	"os"
	"time"

	"github.com/getsentry/sentry-go"
)

func main() {
	err := sentry.Init(sentry.ClientOptions{
		Dsn:         os.Getenv("DSN"),
		Release:     os.Getenv("RELEASE"),
		Environment: os.Getenv("ENVIRONMENT"),
	})
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	hub := sentry.CurrentHub()
	// PropagationContextFromHeaders takes `sentry-trace` (and baggage) only: handed `traceparent` alone, the SDK keeps
	// its own trace.
	if trace, parent := os.Getenv("TRACE_ID"), os.Getenv("PARENT_SPAN_ID"); trace != "" && parent != "" && os.Getenv("TRACE_HEADER") != "traceparent" {
		// The scope's propagation context: error events carry this trace.
		pc, perr := sentry.PropagationContextFromHeaders(trace+"-"+parent+"-1", "")
		if perr != nil {
			fmt.Fprintln(os.Stderr, perr)
			os.Exit(1)
		}
		hub.Scope().SetPropagationContext(pc)
	}
	msg := os.Getenv("MESSAGE")
	if msg == "" {
		msg = "mue driver known error"
	}
	hub.CaptureException(errors.New(msg))
	if !sentry.Flush(10 * time.Second) {
		fmt.Fprintln(os.Stderr, "flush timed out")
		os.Exit(1)
	}
	fmt.Println(`{"ok":true,"sdk":"sentry.go"}`)
}
