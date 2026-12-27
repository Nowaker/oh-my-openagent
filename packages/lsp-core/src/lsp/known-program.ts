import { existsSync, readFileSync, realpathSync } from "node:fs"
import { dirname, join, resolve } from "node:path"

/**
 * Whether `binary` is, behind its links, the file that the npm package `packageName` installs as `program`.
 * False for everything that cannot be told, such as a shell shim or a program from another source.
 */
export function isProgramOf(packageName: string, program: string, binary: string): boolean {
  try {
    const file = realpathSync(binary)
    let directory = dirname(file)
    while (!existsSync(join(directory, "package.json"))) {
      if (dirname(directory) === directory) return false
      directory = dirname(directory)
    }
    const manifest: unknown = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"))
    if (typeof manifest !== "object" || manifest === null || !("name" in manifest) || !("bin" in manifest)) return false
    if (manifest.name !== packageName || typeof manifest.bin !== "object" || manifest.bin === null) return false
    const entry: unknown = Reflect.get(manifest.bin, program)
    return typeof entry === "string" && resolve(directory, entry) === file
  } catch {
    return false
  }
}
