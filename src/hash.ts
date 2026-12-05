import { createHash } from 'node:crypto';
import type { FileHandle } from '@matatbread/matbot-plugin-api';

// Content identity, so "unchanged" is decided by what a document says rather than by its version. A
// version is a random UUID minted at every write (and a file's is whatever its backend chose: an mtime on
// the filesystem, the SIZE on SQLite), so two copies of identical content routinely carry different
// versions, and an edit can leave a file's version where it was.

// JSON with every object's keys sorted, so two backends that hand back the same document with its keys in
// a different order hash alike. `undefined` members vanish exactly as JSON.stringify drops them: that is
// what a backend storing JSON would have done to them anyway.
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => {
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return v;
    const sorted: Record<string, unknown> = {};
    for (const k of Object.keys(v).sort()) sorted[k] = (v as Record<string, unknown>)[k];
    return sorted;
  });
}

// `version` is left out: it is the store's concurrency token, not content, and a document copied verbatim
// keeps its source's anyway.
export function documentHash(doc: { version: string }): string {
  const { version: _version, ...content } = doc;
  return createHash('sha256').update(canonical(content)).digest('hex');
}

// The bytes and the metadata a `put` carries. Not `createdAt`, `version` or `size`: no backend lets a put
// set the first two, and the size is the bytes'.
export async function fileHash(handle: FileHandle, signal?: AbortSignal): Promise<string> {
  const h = createHash('sha256');
  h.update(canonical({
    mimeType:  handle.mimeType,
    sessionId: handle.sessionId,
    messageId: handle.messageId,
    namespace: handle.namespace,
    allowed:   handle.allowed,
  }));
  h.update('\n');
  for await (const chunk of handle.stream(signal)) h.update(chunk);
  return h.digest('hex');
}
