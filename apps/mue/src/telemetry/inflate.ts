// Provenance: Mue's own bounded decompression with Compression Streams per WHATWG, shared by the gate's body reader
// (`readBody`) and the PostHog capture parser (`inflate`). Written for Mue; no FSL (Sentry server, Relay, sentry-cli) or
// PolyForm (Bugsink) source was consulted (A12). Web APIs only.

export type InflateResult = { bytes: Uint8Array } | { error: "too_large" | "malformed" };

/**
 * `stream` undone through `formats` (listed in the order they were applied: the last is undone first), at most `cap`
 * bytes out and `rawCap` bytes in. The compressed input is fed to the decoder in 1 KB slices and the output is pulled
 * chunk by chunk, so a zip bomb stops inflating once the cap is passed (a slice can inflate to about 1 MB at gzip's
 * best ratio, never more). Without formats the bytes are read as they are, capped at the smaller of the two.
 */
export async function boundedInflate(stream: ReadableStream<Uint8Array>, formats: readonly string[], cap: number, rawCap = cap): Promise<InflateResult> {
  const outCap = formats.length ? cap : Math.min(cap, rawCap);
  let rawTooLarge = false;
  const source = stream.getReader();
  let reader = source;
  // Pumped by hand, never `pipeThrough`: when a request's bytes arrive between taking `.body` and reading it (a route
  // waiting on its database), Bun 1.3.3 throws inside the pipe, outside any promise we hold, and the process exits.
  const pump = async (from: ReadableStreamDefaultReader<Uint8Array>, to: WritableStreamDefaultWriter<Uint8Array>, limit: number) => {
    let raw = 0;
    try {
      for (;;) {
        const { value, done } = await from.read();
        if (done) return await to.close();
        raw += value.byteLength;
        if (raw > limit) {
          rawTooLarge = true;
          throw new Error("too large");
        }
        for (let i = 0; i < value.byteLength; i += 1024) await to.write(value.subarray(i, i + 1024));
      }
    } catch (e) {
      await Promise.allSettled([from.cancel(e), to.abort(e)]);
    }
  };
  for (const [i, f] of [...formats].reverse().entries()) {
    const d = new DecompressionStream(f as CompressionFormat) as unknown as ReadableWritablePair<Uint8Array, Uint8Array>;
    void pump(reader, d.writable.getWriter(), i ? Infinity : rawCap);
    reader = d.readable.getReader();
  }
  // A pump waiting on an idle client does not see its decoder fail: ending the source ends every pump after it.
  const stop = () => void source.cancel().catch(() => {});
  const parts: Uint8Array[] = [];
  let n = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      n += value.byteLength;
      if (n > outCap) {
        await reader.cancel().catch(() => {});
        stop();
        return { error: "too_large" };
      }
      parts.push(value);
    }
  } catch {
    stop();
    return { error: rawTooLarge ? "too_large" : "malformed" };
  }
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.byteLength;
  }
  return { bytes: out };
}
