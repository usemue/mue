// B1 driver: sentry-java core (MIT, io.sentry:sentry 8.64.0 from Maven Central, no runtime dependencies) on the JDK, with
// its default HttpURLConnection transport (the one sentry-android uses). Contract in test/telemetry-mock.ts.
// Run: java -cp sentry-8.64.0.jar Driver.java
import io.sentry.Sentry;
import java.util.List;

public class Driver {
  public static void main(String[] args) {
    var env = System.getenv();
    Sentry.init(o -> {
      o.setDsn(env.get("DSN"));
      o.setRelease(env.get("RELEASE"));
      o.setEnvironment(env.get("ENVIRONMENT"));
      o.setEnableUncaughtExceptionHandler(false);
      o.setSendClientReports(true);
    });
    String trace = env.get("TRACE_ID");
    String parent = env.get("PARENT_SPAN_ID");
    // continueTrace takes `sentry-trace` (and baggage) only: handed `traceparent` alone, the SDK keeps its own trace.
    if (trace != null && parent != null && !"traceparent".equals(env.get("TRACE_HEADER"))) {
      // Sets the scope's propagation context: error events carry this trace.
      Sentry.continueTrace(trace + "-" + parent + "-1", List.of());
    }
    try {
      throw new IllegalStateException(env.getOrDefault("MESSAGE", "mue driver known error"));
    } catch (IllegalStateException e) {
      Sentry.captureException(e);
    }
    Sentry.flush(10_000);
    Sentry.close();
    System.out.println("{\"ok\":true,\"sdk\":\"sentry.java\"}");
  }
}
