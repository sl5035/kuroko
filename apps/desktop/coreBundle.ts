import path from "node:path"
import { build, type BuildOptions, type Plugin } from "vite"
import { CORE_PROCESS_FILE } from "./src/main/supervisor/coreProcess"

/** The first file of the core's own process, by the name the core's package exports it under. */
const CORE_PROCESS = "@kuroko/core/process"

export interface CoreBundle {
  code: string
  /** Every source file the bundle was made from. */
  modules: string[]
}

/**
 * Bundles the core's process into one script: the core and every library it imports, with only Node's own modules
 * left to load. `root` is the app's folder, which the core is found from, and `target` the Node it will run on.
 */
export async function bundleCoreProcess(root: string, target: BuildOptions["target"]): Promise<CoreBundle> {
  const built = await build({
    root,
    configFile: false,
    logLevel: "warn",
    // A build for Node that leaves no library outside the script.
    ssr: { noExternal: true },
    build: {
      ssr: true,
      write: false,
      target,
      minify: false,
      rolldownOptions: {
        input: { core: CORE_PROCESS },
        output: { format: "cjs", codeSplitting: false },
        onLog(level, log, handler) {
          // sqlite-vec looks for its library with import.meta.resolve, which this format lacks. The shell names
          // the library to the core instead, so that code never runs.
          if (log.code === "EMPTY_IMPORT_META" && log.id?.includes("sqlite-vec")) return
          // unpdf looks with it for pdfjs-dist's fonts, for a document it opens itself; the core opens each with pdf.js's
          // own call instead, so that code never runs either.
          if (log.code === "EMPTY_IMPORT_META" && log.id?.includes("unpdf")) return
          handler(level, log)
        }
      }
    }
  })
  const outputs = Array.isArray(built) ? built : [built]
  const files = outputs.flatMap((output) => ("output" in output ? output.output : []))
  const [script, ...others] = files
  if (script?.type !== "chunk" || others.length > 0) {
    throw new Error(`The core's process was built into ${files.length} files, not into one script`)
  }
  // The rest are modules the bundler made up itself, which no file holds: its own runtime, and stand-ins for
  // libraries that are not installed.
  return { code: script.code, modules: script.moduleIds.filter((id) => path.isAbsolute(id)) }
}

/**
 * Adds the core's process to the shell's build as a file of its own. As a second entry of that build it would
 * share chunks with the shell, and the core's process must be one file that holds nothing of the shell.
 */
export function coreProcessPlugin(): Plugin {
  let root = ""
  let target: BuildOptions["target"]
  return {
    name: "kuroko:core-process",
    apply: "build",
    configResolved(config) {
      root = config.root
      target = config.build.target
    },
    async buildStart() {
      const bundle = await bundleCoreProcess(root, target)
      this.emitFile({ type: "prebuilt-chunk", fileName: CORE_PROCESS_FILE, code: bundle.code })
      // A build that watches its files then builds the core's process again when the core changes, too.
      for (const file of bundle.modules) this.addWatchFile(file)
    }
  }
}
