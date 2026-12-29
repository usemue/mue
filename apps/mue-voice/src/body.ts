// Request bodies, read no further than a limit: whoever calls, however much they send, and whether or not they said how much.

/** The bytes of `req`'s body, or null when it is over `max`: refused on its declared length, else at the chunk that passes it. */
export async function readCapped(req: Request, max: number): Promise<Uint8Array<ArrayBuffer> | null> {
  if (Number(req.headers.get("content-length") ?? 0) > max) return null;
  if (!req.body) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = (req.body as ReadableStream<Uint8Array>).getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return new Uint8Array(Buffer.concat(chunks));
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
}

/** The body as text, or null when it is over `max`. */
export async function readText(req: Request, max: number): Promise<string | null> {
  const body = await readCapped(req, max);
  return body && new TextDecoder().decode(body);
}
