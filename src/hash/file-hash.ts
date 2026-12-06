import SparkMD5 from "spark-md5";

/**
 * MD5 of a File. Prefers a Web Worker (the file is read in ~4 MiB chunks
 * there); falls back to a chunked main-thread hash when no worker can be
 * created. `onProgress` receives 0..1 as chunks complete.
 *
 * The result identifies the file's *content* — it is the primary key for
 * matching config files against splat files (see viewer/config.ts).
 */
export function hashFile(
  file: File,
  onProgress?: (fraction: number) => void,
): Promise<string> {
  if (typeof Worker !== "undefined") {
    try {
      return hashInWorker(file, onProgress);
    } catch {
      // Fall through to the main-thread path below.
    }
  }
  return hashInMain(file, onProgress);
}

type WorkerOut =
  | { type: "progress"; fraction: number }
  | { type: "done"; md5: string }
  | { type: "error"; message: string };

function hashInWorker(
  file: File,
  onProgress?: (fraction: number) => void,
): Promise<string> {
  const worker = new Worker(
    new URL("./file-hash.worker.ts", import.meta.url),
    { type: "module" },
  );
  return new Promise((resolve, reject) => {
    worker.onmessage = (e: MessageEvent<WorkerOut>) => {
      const msg = e.data;
      if (msg.type === "progress") {
        onProgress?.(msg.fraction);
      } else if (msg.type === "done") {
        worker.terminate();
        resolve(msg.md5);
      } else {
        worker.terminate();
        reject(new Error(msg.message));
      }
    };
    worker.onerror = (e) => {
      worker.terminate();
      reject(new Error(e.message || "hash worker failed"));
    };
    worker.postMessage({ file });
  });
}

/**
 * Main-thread fallback, kept off the event loop between 1 MiB chunks.
 * Only for environments without workers (or a broken worker start) — real
 * use is served by the worker path.
 */
async function hashInMain(
  file: File,
  onProgress?: (fraction: number) => void,
): Promise<string> {
  const total = Math.max(1, file.size);
  const chunkBytes = 1024 * 1024;
  const stringSlice = 0x8000;
  const hash = new SparkMD5();
  let offset = 0;
  while (offset < total) {
    const end = Math.min(offset + chunkBytes, total);
    const buf = new Uint8Array(await file.slice(offset, end).arrayBuffer());
    if (buf.length === 0) break;
    let str = "";
    for (let i = 0; i < buf.length; i += stringSlice) {
      str += String.fromCharCode(
        ...buf.subarray(i, Math.min(i + stringSlice, buf.length)),
      );
    }
    hash.appendBinary(str);
    offset += buf.length;
    onProgress?.(Math.min(1, offset / total));
    // Yield so a tiny file never starves the UI, and a big one doesn't.
    await new Promise((r) => setTimeout(r, 0));
  }
  return hash.end();
}
