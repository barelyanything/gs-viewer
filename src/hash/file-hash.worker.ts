import SparkMD5 from "spark-md5";

/**
 * Incremental MD5 of a File, in ~4 MiB chunks, off the main thread.
 * A multi-GB PLY must not block the UI, and a File is structured-cloneable
 * into the worker, so we read `file.slice(...)` chunks here and report
 * progress as we go.
 *
 * Messages in:  { file: File }
 * Messages out: { type: "progress", fraction: number }
 *               { type: "done", md5: string }
 *               { type: "error", message: string }
 */

const CHUNK_BYTES = 4 * 1024 * 1024;
const STRING_SLICE = 0x8000; // fromCharCode.apply argument cap

/** A Uint8Array to a latin-1 binary string, in safe slices. */
function toBinaryString(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += STRING_SLICE) {
    out += String.fromCharCode(
      ...bytes.subarray(i, Math.min(i + STRING_SLICE, bytes.length)),
    );
  }
  return out;
}

self.onmessage = (e: MessageEvent<{ file: File }>): void => {
  const file = e.data.file;
  const total = Math.max(1, file.size);
  const hash = new SparkMD5();
  let offset = 0;

  void (async () => {
    try {
      while (offset < total) {
        const chunk = file.slice(offset, offset + CHUNK_BYTES);
        const buf = new Uint8Array(await chunk.arrayBuffer());
        if (buf.length === 0) break; // avoid an infinite loop on odd sizes
        hash.appendBinary(toBinaryString(buf));
        offset += buf.length;
        self.postMessage({
          type: "progress",
          fraction: Math.min(1, offset / total),
        });
      }
      self.postMessage({ type: "done", md5: hash.end() });
    } catch (err) {
      self.postMessage({
        type: "error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  })();
};
