import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * Where uploaded files live. Services only ever hold a key, so an S3 implementation of this
 * interface (key = object key) can replace the disk one without touching them or the database.
 */
export interface FileStorage {
  put(key: string, data: Buffer): Promise<void>;
  get(key: string): Promise<Buffer>;
  delete(key: string): Promise<void>;
}

/**
 * A relative directory means "relative to the repository": the service that writes a file and the
 * worker that reads it start in different folders, and must still agree.
 */
function resolveDirectory(directory: string) {
  if (path.isAbsolute(directory)) return directory;
  for (let folder = process.cwd(); folder !== path.dirname(folder); folder = path.dirname(folder)) {
    const manifest = path.join(folder, "package.json");
    if (existsSync(manifest) && JSON.parse(readFileSync(manifest, "utf8")).workspaces) return path.resolve(folder, directory);
  }
  return path.resolve(directory);
}

/** Files on a persistent disk volume. */
export function createLocalStorage(directory: string): FileStorage {
  const root = resolveDirectory(directory);
  // Only the file name is used: a key can never leave the directory, and rows written before this
  // package existed (which stored a whole path) still resolve.
  const locate = (key: string) => path.join(root, path.basename(key));
  return {
    async put(key, data) {
      await mkdir(root, { recursive: true, mode: 0o700 });
      await writeFile(locate(key), data, { flag: "wx", mode: 0o600 });
    },
    get: (key) => readFile(locate(key)),
    delete: (key) => rm(locate(key), { force: true }),
  };
}
