import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { randomBytes } from "node:crypto";

/**
 * Write a file atomically: a sibling temporary file is fsynced, then renamed
 * over the destination. On POSIX the final file has `mode` permissions.
 */
export function atomicWriteFileSync(
  filePath: string,
  data: string | Buffer,
  mode = 0o600,
): void {
  const directory = dirname(filePath);
  mkdirSync(directory, { recursive: true, mode: 0o700 });

  const temporary = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  let descriptor: number | null = null;
  try {
    descriptor = openSync(temporary, "wx", mode);
    writeFileSync(descriptor, data);
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = null;
    renameSync(temporary, filePath);
  } catch (error) {
    if (descriptor !== null) {
      try {
        closeSync(descriptor);
      } catch {
        // Ignore close failures while unwinding.
      }
    }
    try {
      unlinkSync(temporary);
    } catch {
      // The temporary file may not exist.
    }
    throw error;
  }
}
