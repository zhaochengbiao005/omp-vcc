import { closeSync, openSync, readSync } from "node:fs";

/**
 * Stream a JSONL file line-by-line without materializing it as one string.
 * Returns false when the file does not exist (ENOENT) and rethrows other IO errors.
 */
export const forEachJsonlLine = (file: string, onLine: (line: Buffer) => void): boolean => {
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return false;
    throw err;
  }

  const chunk = Buffer.allocUnsafe(64 * 1024);
  let pending: Buffer[] = [];
  let pendingLength = 0;

  try {
    let bytesRead: number;
    while ((bytesRead = readSync(fd, chunk, 0, chunk.length, null)) > 0) {
      let start = 0;
      for (let i = 0; i < bytesRead; i++) {
        if (chunk[i] !== 0x0a) continue;

        const segment = chunk.subarray(start, i);
        if (pendingLength > 0) {
          pending.push(segment);
          onLine(Buffer.concat(pending, pendingLength + segment.length));
          pending = [];
          pendingLength = 0;
        } else {
          onLine(segment);
        }
        start = i + 1;
      }

      if (start < bytesRead) {
        const remainder = Buffer.from(chunk.subarray(start, bytesRead));
        pending.push(remainder);
        pendingLength += remainder.length;
      }
    }

    if (pendingLength > 0) onLine(Buffer.concat(pending, pendingLength));
  } finally {
    closeSync(fd);
  }
  return true;
};
