// B1 driver: the `sentry` crate (MIT) 0.49.6 with its ureq transport. Contract in test/telemetry-mock.ts.
use std::env;
use std::time::Duration;

#[derive(Debug)]
struct KnownError(String);

impl std::fmt::Display for KnownError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for KnownError {}

fn main() {
    let var = |k: &str| env::var(k).unwrap_or_default();
    let options = sentry::ClientOptions::new().release(var("RELEASE")).environment(var("ENVIRONMENT")).traces_sample_rate(1.0);
    let guard = sentry::init((var("DSN"), options));
    let (trace, parent) = (var("TRACE_ID"), var("PARENT_SPAN_ID"));
    let which = env::var("TRACE_HEADER").unwrap_or_else(|_| "sentry-trace".into());
    let (st, tp) = (format!("{trace}-{parent}-1"), format!("00-{trace}-{parent}-01"));
    let mut headers: Vec<(&str, &str)> = Vec::new();
    if which != "traceparent" {
        headers.push(("sentry-trace", st.as_str()));
    }
    if which != "sentry-trace" {
        headers.push(("traceparent", tp.as_str()));
    }
    let mut tx = None;
    if !trace.is_empty() && !parent.is_empty() {
        // A transaction continuing the incoming trace (from whichever header the SDK reads), on the scope: error events
        // carry its trace.
        let ctx = sentry::TransactionContext::continue_from_headers("b1", "driver", headers);
        let t = sentry::start_transaction(ctx);
        sentry::configure_scope(|s| s.set_span(Some(t.clone().into())));
        tx = Some(t);
    }
    let msg = env::var("MESSAGE").unwrap_or_else(|_| "mue driver known error".into());
    let r: Result<(), KnownError> = Err(KnownError(msg));
    if let Err(e) = r {
        sentry::capture_error(&e);
    }
    drop(tx);
    let ok = guard.flush(Some(Duration::from_secs(10)));
    drop(guard);
    if !ok {
        eprintln!("flush timed out");
        std::process::exit(1);
    }
    println!("{{\"ok\":true,\"sdk\":\"sentry.rust\"}}");
}
