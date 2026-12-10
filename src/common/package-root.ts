import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Pi loads the extension from TypeScript source (src/) because Pi reloads it with fresh code on /reload, while it
// keeps compiled ESM (dist/) cached for the life of the process. The CLI, daemon and workers run compiled code
// from dist/src. Resolve package files from the package root so both layouts find the same files.
export function packageRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const up2 = path.resolve(here, "../..");
  return path.basename(up2) === "dist" ? path.resolve(here, "../../..") : up2;
}

// Worker threads always run compiled code: Node cannot run the TypeScript sources directly.
export function compiledWorkerUrl(name: string): URL {
  return pathToFileURL(path.join(packageRoot(), "dist", "src", "extension", name));
}
