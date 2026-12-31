/** Far above any provider callback, and small enough that junk costs little. */
export const MAX_CALLBACK_BYTES = 256 * 1024;

/**
 * Read a request body as text, giving up once it passes `maxBytes`.
 *
 * For routes anyone may call. `request.text()` followed by a length check has
 * already held the whole body in memory, and a chunked request carries no
 * Content-Length to check first. Null means too large.
 */
export async function readBodyText(request: Request, maxBytes: number): Promise<string | null> {
  if (Number(request.headers.get('content-length')) > maxBytes) return null;
  if (!request.body) return request.text();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}
