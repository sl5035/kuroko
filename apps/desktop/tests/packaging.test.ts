import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { load } from "js-yaml"
import { describe, expect, it } from "vitest"
import { dropRuntimeSettings } from "../src/main/environment"
import { vecExtensionPath } from "../src/main/supervisor/coreProcess"
import { shellSource } from "./shellSource"

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const REPO_ROOT = path.resolve(APP_ROOT, "../..")
const ENTITLEMENTS = "resources/entitlements.mac.plist"

const read = (root: string, file: string): string => fs.readFileSync(path.join(root, file), "utf8")
/** The configuration as electron-builder sees it: it reads the file with the same parser. */
const config: unknown = load(read(APP_ROOT, "electron-builder.yml"))
const appPackage = JSON.parse(read(APP_ROOT, "package.json")) as {
  build?: unknown
  scripts: Record<string, string>
  dependencies: Record<string, string>
  devDependencies: Record<string, string>
}

describe("the electron-builder configuration", () => {
  // electron-builder looks in package.json first, and with a "build" key there it never opens the file.
  it("is the only one", () => {
    expect(appPackage.build).toBeUndefined()
  })

  it("makes one app for an Apple Silicon Mac, with nothing to hand out, publish or notarize", () => {
    expect(config).toHaveProperty("mac.target", [{ target: "dir", arch: "arm64" }])
    expect(config).toHaveProperty("publish", null)
    expect(config).toHaveProperty("mac.notarize", false)
    for (const section of ["dmg", "pkg", "mas", "win", "linux"]) expect(config).not.toHaveProperty(section)
  })

  // With no file named for the helper processes, electron-builder signs them with a wider set of its own.
  it("signs the app and its helper processes with the hardened runtime and the app's entitlements", () => {
    expect(config).toHaveProperty("mac.hardenedRuntime", true)
    expect(config).toHaveProperty("mac.entitlements", ENTITLEMENTS)
    expect(config).toHaveProperty("mac.entitlementsInherit", ENTITLEMENTS)
  })

  // Setting the fuses changes the Electron binary, which Apple Silicon then runs only once it is signed again.
  it("fails rather than leave the app unsigned, which could not start", () => {
    expect(config).toHaveProperty("forceCodeSigning", true)
  })

  it("sets the fuses that keep the binary from running anything but the app's own archive", () => {
    expect(config).toHaveProperty("asar", true)
    expect(config).toHaveProperty("electronFuses", {
      runAsNode: false,
      enableNodeOptionsEnvironmentVariable: false,
      enableNodeCliInspectArguments: false,
      enableEmbeddedAsarIntegrityValidation: true,
      onlyLoadAppFromAsar: true
    })
  })

  // No fuse turns off the folder of compiled code that NODE_COMPILE_CACHE names. Node leaves it alone while this
  // variable is set, and macOS sets it before the binary starts.
  it("has macOS start the app with Node's compile cache turned off", () => {
    expect(config).toHaveProperty("mac.extendInfo.LSEnvironment", { NODE_DISABLE_COMPILE_CACHE: "1" })
  })

  // An installed app starts again without any other variable of Node's, so one set here would do so at every start.
  it("has macOS set nothing that the app would start again to be rid of", () => {
    const { mac } = config as { mac: { extendInfo: { LSEnvironment: Record<string, string> } } }
    expect(dropRuntimeSettings({ ...mac.extendInfo.LSEnvironment }, ["/Applications/Kuroko.app/Contents/MacOS/Kuroko"])).toBe(false)
  })

  it("keeps Kuroko out of the Dock, and says what the microphone, system audio and the screen are used for", () => {
    expect(config).toHaveProperty("mac.extendInfo.LSUIElement", true)
    for (const key of ["NSMicrophoneUsageDescription", "NSAudioCaptureUsageDescription", "NSScreenCaptureUsageDescription"]) {
      expect(config).toHaveProperty(`mac.extendInfo.${key}`, expect.stringMatching(/^Kuroko \S/))
    }
  })

  // A folder added as a source may lie in a place macOS protects, and the core's first read there asks for it in Kuroko's name.
  it("says why Kuroko reads a folder in each place macOS protects", () => {
    for (const key of [
      "NSDocumentsFolderUsageDescription",
      "NSDesktopFolderUsageDescription",
      "NSDownloadsFolderUsageDescription",
      "NSFileProviderDomainUsageDescription",
      "NSRemovableVolumesUsageDescription",
      "NSNetworkVolumesUsageDescription"
    ]) {
      expect(config).toHaveProperty(`mac.extendInfo.${key}`, expect.stringMatching(/^Kuroko \S/))
    }
  })
})

describe("the app's dependencies", () => {
  /** The package an import names: the first part of its path, or the first two under a scope. */
  const packageOf = (from: string): string =>
    from
      .split("/")
      .slice(0, from.startsWith("@") ? 2 : 1)
      .join("/")
  const imports = shellSource().flatMap(({ text }) => [...text.matchAll(/\bfrom "([^"]+)"/g)].map(([, from]) => from))
  const outside = imports.filter((from) => !from.startsWith(".") && !from.startsWith("node:") && from !== "electron")
  const packages = [...new Set(outside.map(packageOf))].sort()
  const ownPackages = packages.filter((name) => name.startsWith("@kuroko/"))

  // electron-builder packs every package listed as a dependency, with all it depends on, whatever `files` says.
  // What the interface imports is already inside its built script, so that belongs under devDependencies.
  it("are exactly the packages the shell imports from outside this workspace", () => {
    expect(Object.keys(appPackage.dependencies).sort()).toEqual(packages.filter((name) => !ownPackages.includes(name)))
  })

  // The build leaves out of the shell's file only what is listed as a dependency, so these are built into it,
  // and packing them as well would put the core's source and its libraries into the app a second time.
  it("leave out this workspace's own packages, which the build puts inside the shell's file", () => {
    expect(ownPackages).toEqual(["@kuroko/core", "@kuroko/protocol"])
    for (const name of ownPackages) expect(appPackage.devDependencies[name]).toBe("workspace:*")
  })
})

describe("the sqlite-vec library", () => {
  // The core is handed the library's path, and a file inside app.asar is not one the system can load.
  it("is copied from where a run from the source tree finds it to where the packaged app looks for it", () => {
    const { extraResources } = config as { extraResources: Array<{ from: string; to: string }> }
    const copied = extraResources.map(({ from, to }) => ({ from: path.resolve(APP_ROOT, from), to: path.join("/Resources", to) }))
    expect(copied).toContainEqual({
      from: vecExtensionPath({ packaged: false, resourcesPath: "/Resources", appPath: APP_ROOT }),
      to: vecExtensionPath({ packaged: true, resourcesPath: "/Resources", appPath: APP_ROOT })
    })
  })
})

describe("the resources folder", () => {
  // electron-builder leaves this folder out of the app, so a file its configuration does not name goes nowhere.
  it("holds only files the configuration names", () => {
    const named = read(APP_ROOT, "electron-builder.yml")
    const unused = fs.readdirSync(path.join(APP_ROOT, "resources")).filter((file) => !named.includes(`resources/${file}`))
    expect(unused).toEqual([])
  })
})

describe("the entitlements", () => {
  it("are the two the app needs under the hardened runtime, and no more", () => {
    const plist = read(APP_ROOT, ENTITLEMENTS).replace(/<!--[\s\S]*?-->/g, "")
    const granted = [...plist.matchAll(/<key>([^<]+)<\/key>\s*<true\/>/g)].map(([, key]) => key)
    expect(granted).toEqual(["com.apple.security.cs.allow-jit", "com.apple.security.device.audio-input"])
    expect(plist.match(/<key>/g)).toHaveLength(granted.length)
  })
})

describe("the Electron that is packaged", () => {
  // electron-builder looks for the installed package beside the app, where this workspace does not keep it.
  // It then takes the version from package.json, and stops unless that is one exact version.
  it("is named by an exact version", () => {
    expect(appPackage.devDependencies.electron).toMatch(/^\d+\.\d+\.\d+$/)
  })

  // An Electron before 45 asks for system audio as media that names no device, which the permission rule refuses: it would be silent.
  it("is 45 or later, which asks for system audio as a display capture", () => {
    const [major] = appPackage.devDependencies.electron.split(".")
    expect(Number(major)).toBeGreaterThanOrEqual(45)
  })
})

describe("the install scripts pnpm is told about", () => {
  /** Whether a package is installed and runs something when it is: a script of its own, or a native build. */
  function runsAtInstall(name: string): boolean {
    const folder = path.join(REPO_ROOT, "node_modules", name)
    if (!fs.existsSync(path.join(folder, "package.json"))) return false
    const { scripts = {} } = JSON.parse(read(folder, "package.json")) as { scripts?: Record<string, string> }
    return ["preinstall", "install", "postinstall"].some((script) => script in scripts) || fs.existsSync(path.join(folder, "binding.gyp"))
  }

  // An entry for anything else decides nothing today, and would decide for whichever package later takes the name.
  it("are all scripts that an installed package has", () => {
    const workspace = load(read(REPO_ROOT, "pnpm-workspace.yaml")) as { allowBuilds: Record<string, boolean> }
    expect(Object.keys(workspace.allowBuilds).filter((name) => !runsAtInstall(name))).toEqual([])
  })
})

describe("pnpm build:local", () => {
  const script = path.join(REPO_ROOT, "scripts/build-local.sh")

  it("runs the script that builds, signs and installs the app", () => {
    const rootPackage = JSON.parse(read(REPO_ROOT, "package.json")) as { scripts: Record<string, string> }
    expect(rootPackage.scripts["build:local"]).toBe("bash scripts/build-local.sh")
    expect(fs.existsSync(script)).toBe(true)
  })

  // The script checks for the certificate first and names it, so every build is signed with the same one. The other way
  // to package is the release's own script, which signs ad hoc (release.test.ts).
  it("is the way to package on this Mac: no script of the app runs electron-builder on its own", () => {
    expect(Object.values(appPackage.scripts).filter((command) => command.includes("electron-builder"))).toEqual([])
  })

  // Only a person runs the script, on their own Mac. Here bash reads it through without running any of it.
  it("is a script bash can read, and one that stops at the first command that fails", () => {
    execFileSync("bash", ["-n", script])
    expect(fs.readFileSync(script, "utf8")).toMatch(/^set -euo pipefail$/m)
  })
})
