import * as fs from "node:fs";
import * as path from "node:path";

/** Read and validate the same open file, with a hard byte limit when requested. */
export function readRegularFileSync(
  filename: string,
  maxBytes?: number,
): { stat: fs.Stats; bytes: Buffer } {
  const before = fs.lstatSync(filename);
  if (!before.isFile() || before.nlink !== 1) throw new Error("Expected an unlinked regular file");
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  const fd = fs.openSync(filename, flags);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== before.dev || stat.ino !== before.ino) {
      throw new Error("File changed before it could be opened");
    }
    if (maxBytes === undefined) return { stat, bytes: fs.readFileSync(fd) };
    if (stat.size > maxBytes) throw new Error("File exceeds the read limit");
    const buffer = Buffer.allocUnsafe(maxBytes + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const read = fs.readSync(fd, buffer, offset, buffer.length - offset, null);
      if (read === 0) return { stat, bytes: buffer.subarray(0, offset) };
      offset += read;
    }
    throw new Error("File exceeds the read limit");
  } finally {
    fs.closeSync(fd);
  }
}

/** Publish private text from a unique temporary file on the same volume. */
export function writePrivateTextSync(filename: string, contents: string): void {
  const parent = path.dirname(path.resolve(filename));
  const temporary = fs.mkdtempSync(path.join(parent, ".nexus-write-"));
  const staged = path.join(temporary, "content");
  try {
    fs.writeFileSync(staged, contents, { encoding: "utf8", flag: "wx", mode: 0o600 });
    fs.renameSync(staged, filename);
  } finally {
    try { fs.unlinkSync(staged); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    } finally {
      fs.rmdirSync(temporary);
    }
  }
}
