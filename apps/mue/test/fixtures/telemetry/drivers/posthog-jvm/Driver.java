// B17 driver: posthog-android's JVM core, the unmodified `com.posthog:posthog` artifact (MIT, pinned with its runtime
// jars in test/telemetry-mock.ts PINS_P2), pointed at the gate as its host. Environment: HOST, KEY, RELEASE, ENVIRONMENT,
// DISTINCT_ID, EVENT, FLAG, STORAGE (a directory for the core's file queue), DEBUG=1 for the SDK's own log. Captures one
// event with the release and environment as properties, reloads flags (remote) and reads FLAG, flushes and closes.
// Prints one JSON line. Run as `java -cp <jars> Driver.java`.
import com.posthog.PostHog;
import com.posthog.PostHogConfig;
import com.posthog.PostHogInterface;
import java.lang.reflect.Constructor;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

public class Driver {
  /** PostHogConfig(apiKey, host) with every other parameter at its Kotlin default (the synthetic defaults constructor). */
  static PostHogConfig config(String key, String host) throws Exception {
    for (Constructor<?> c : PostHogConfig.class.getConstructors()) {
      Class<?>[] t = c.getParameterTypes();
      if (t.length < 4 || !t[t.length - 1].getName().equals("kotlin.jvm.internal.DefaultConstructorMarker")) continue;
      Object[] a = new Object[t.length];
      a[0] = key;
      a[1] = host;
      // t = n parameters, ceil(n / 32) int masks (bit set = use the default), the marker.
      int n = t.length - 2;
      while (n + (n + 31) / 32 + 1 != t.length) n--;
      int masks = (n + 31) / 32;
      for (int i = 2; i < n; i++) {
        Object v = null;
        if (t[i] == boolean.class) v = Boolean.FALSE;
        else if (t[i] == int.class) v = Integer.valueOf(0);
        else if (t[i] == long.class) v = Long.valueOf(0);
        else if (t[i] == double.class) v = Double.valueOf(0);
        else if (t[i] == float.class) v = Float.valueOf(0);
        a[i] = v;
      }
      for (int m = 0; m < masks; m++) {
        int bits = 0;
        for (int b = 0; b < 32; b++) {
          int i = m * 32 + b;
          if (i >= 2 && i < n) bits |= 1 << b;
        }
        a[n + m] = bits;
      }
      a[t.length - 1] = null;
      return (PostHogConfig) c.newInstance(a);
    }
    throw new IllegalStateException("no PostHogConfig defaults constructor");
  }

  static String json(Object v) {
    if (v == null) return "null";
    if (v instanceof Boolean || v instanceof Number) return v.toString();
    return "\"" + v.toString().replace("\\", "\\\\").replace("\"", "\\\"") + "\"";
  }

  public static void main(String[] args) throws Exception {
    Map<String, String> env = System.getenv();
    try {
      PostHogConfig cfg = config(env.get("KEY"), env.get("HOST"));
      cfg.setFlushAt(1);
      if ("1".equals(env.get("DEBUG"))) cfg.setDebug(true);
      // The core queues events in files under the storage prefix (posthog-android sets its cache dir): without one,
      // captures are never sent.
      cfg.setStoragePrefix(env.get("STORAGE"));
      cfg.setPreloadFeatureFlags(false);
      cfg.setSendFeatureFlagEvent(false);
      PostHog.Companion.setup(cfg);
      PostHogInterface ph = PostHog.Companion;
      String id = env.get("DISTINCT_ID");
      ph.identify(id, null, null, null);
      Map<String, Object> props = new HashMap<>();
      props.put("$release", env.get("RELEASE"));
      props.put("release", env.get("RELEASE"));
      props.put("environment", env.get("ENVIRONMENT"));
      ph.capture(env.get("EVENT"), id, props, null, null, null, null, null);
      Object flag = null;
      String key = env.get("FLAG");
      if (key != null && !key.isEmpty()) {
        CountDownLatch loaded = new CountDownLatch(1);
        ph.reloadFeatureFlags(result -> loaded.countDown());
        if (!loaded.await(15, TimeUnit.SECONDS)) throw new IllegalStateException("flags did not load in 15 s");
        flag = ph.getFeatureFlag(key, null);
      }
      ph.flush();
      Thread.sleep(1500);
      ph.close();
      System.out.println("{\"ok\":true,\"sdk\":\"posthog-jvm\",\"version\":" + json(com.posthog.BuildConfig.VERSION_NAME) + ",\"flag\":" + json(flag) + "}");
      System.exit(0);
    } catch (Throwable e) {
      System.out.println("{\"ok\":false,\"error\":" + json(e.getClass().getName() + ": " + e.getMessage()) + "}");
      e.printStackTrace();
      System.exit(1);
    }
  }
}
