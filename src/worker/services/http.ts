/** Bound streamed responses too: Content-Length is advisory and may be absent. */
export async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const contentLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await response.body?.cancel();
    throw new Error('Response exceeds size limit');
  }
  if (!response.body) {return '';}
  const reader = response.body.getReader();
  const chunks: Array<Uint8Array> = [];
  let size = 0;
  try {
    for (;;) {
      const read = await reader.read();
      if (read.done) {break;}
      const value: unknown = read.value;
      if (!ArrayBuffer.isView(value)) {throw new Error('Unexpected stream chunk');}
      const chunk = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      size += chunk.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new Error('Response exceeds size limit');
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(body);
}

export type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
