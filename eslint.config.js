import { builtinModules } from "node:module"
import path from "node:path"
import js from "@eslint/js"
import globals from "globals"
import tseslint from "typescript-eslint"

const ROOT = import.meta.dirname
const CORE_SRC = "packages/core/src"
const PLATFORM = `${CORE_SRC}/platform/**`
const PLATFORM_TESTS = "packages/core/test/platform/**"

// The desktop app's parts: the shell is its main process and preload, the interface is what its windows run, which
// is what they draw (src/renderer) and what captures audio in a window of its own (src/capture).
const SHELL = ["apps/desktop/src/main/**", "apps/desktop/src/preload/**"]
const INTERFACE = ["apps/desktop/src/renderer/**", "apps/desktop/src/capture/**"]
const SHARED = ["apps/desktop/src/shared/**"]
// The one file of the interface that runs on the audio thread instead of in a window.
const WORKLET = ["apps/desktop/src/capture/worklet.ts"]

// Import paths those parts are refused, as patterns for no-restricted-imports.
const ELECTRON = { regex: "^electron(/|$)", message: "A window has no Electron: its code reaches the shell through window.api." }
const NODE_BUILT_INS = { regex: `^(node:|(${builtinModules.join("|")})$)`, message: "A window has no Node." }
const SEPARATE =
  "The shell (src/main, src/preload) and the interface (src/renderer, src/capture) share code only through src/shared, which imports from neither."
// A path that climbs into the other side's folder, by whatever way round and from an alias as from a relative
// path, and for the interface's folder its @/ alias as well. Of a folder named capture only what is inside it:
// the shell has a file of that name, which a path ends in.
const SHELL_CODE = { regex: String.raw`(^|/)\.\./(.*/)?(main|preload)(/|$)`, message: SEPARATE }
const INTERFACE_CODE = { regex: String.raw`^@/|(^|/)\.\./(.*/)?(renderer(/|$)|capture/)`, message: SEPARATE }
// The shell has a folder named capture as well, src/main/capture, which runs the window the interface's code captures
// in. From a folder beside it, a file of it named outright is the shell's own: "../capture/manager". Every other way
// into a folder of that name stays refused.
const SHELL_FOLDERS = ["apps/desktop/src/main/*/**"]
const INTERFACE_CODE_BESIDE_OWN = {
  regex: String.raw`^@/|(^|/)\.\./(.*/)?renderer(/|$)|^(?!\.\./capture/[^/.]+$)(.*/)?\.\./(.*/)?capture/`,
  message: SEPARATE
}
// What the app may take from this workspace's packages: the contract, and for the shell the one file that connects to
// a core's socket. Each is imported by its name; a path that climbs into a package's folder would reach everything in it.
const BY_PATH = String.raw`(^|/)\.\.?/(.*/)?(packages|node_modules)/`
const WINDOW_PACKAGES = {
  regex: `^@kuroko/(?!protocol$)|${BY_PATH}`,
  message: "Of this workspace's packages a window may import only @kuroko/protocol: it reaches the core through the shell."
}
// Of the contract a window takes the types alone: its schemas and its client are code, which stays in the shell.
// Code is loaded by an import or a re-export that is not of types only, and by an import().
const LOADS_CODE = [
  "ImportDeclaration[importKind!='type']",
  "ExportNamedDeclaration[exportKind!='type']",
  "ExportAllDeclaration[exportKind!='type']",
  "ImportExpression"
]
const PROTOCOL_CODE = {
  selector: `:matches(${LOADS_CODE.join(", ")})[source.value='@kuroko/protocol']`,
  message: "A window takes only types from @kuroko/protocol, with import type: its schemas and its client stay in the shell."
}
const SHELL_PACKAGES = {
  regex: `^@kuroko/(?!(protocol|core/client)$)|${BY_PATH}`,
  message: "Of this workspace's packages the shell may import only @kuroko/protocol and @kuroko/core/client: the core is another process."
}

// What reaches the network or runs another program. The shell does each in one file alone: the sign-in to Google sends its
// one request and listens for Google's answer, the check of FileVault runs fdesetup and the diagnostics export runs ditto.
const SIGN_IN_REQUEST = "apps/desktop/src/main/google/oauth.ts"
const SIGN_IN_LISTENER = "apps/desktop/src/main/google/loopback.ts"
const FILE_VAULT_CHECK = "apps/desktop/src/main/sources/fileVault.ts"
const DIAGNOSTICS_EXPORT = "apps/desktop/src/main/diagnostics/exporter.ts"
const ONLY_THE_SIGN_IN =
  "The shell reaches the network only to sign in to Google: src/main/google/oauth.ts sends the one request, loopback.ts gets the answer."
const LISTENER = { regex: "^(node:)?http$", message: ONLY_THE_SIGN_IN }
const PROGRAMS = {
  regex: "^(node:)?child_process$",
  message:
    "Only src/main/sources/fileVault.ts and src/main/diagnostics/exporter.ts may run another program from the shell: fdesetup, which tells whether FileVault is on, and ditto, which writes a diagnostics zip."
}
const WAYS_OUT = [LISTENER, { regex: "^(node:)?(https|http2|net|tls|dgram|dns|dns/promises)$", message: ONLY_THE_SIGN_IN }, PROGRAMS]
// Electron's own client is refused by its name, imported or read from the module: the rest of Electron is the shell's to import.
const ELECTRON_NET = { selector: taken(["net"], "'electron'"), message: ONLY_THE_SIGN_IN }
// What reaches the network with no import, in the main process or in a preload.
const NETWORK_GLOBALS = ["fetch", "WebSocket", "EventSource", "XMLHttpRequest"]

// Kept in one place: a block that sets no-restricted-syntax again replaces these instead of adding to them.
const RESTRICTED_SYNTAX = [
  { selector: "ExportDefaultDeclaration", message: "Use named exports only." },
  { selector: "TSEnumDeclaration", message: "Use a string-literal union instead of an enum." }
]

// What waits on the real clock. A unit test that does is slow when all is well, and fails on a busy machine when
// nothing is broken: vitest's own waits look again every 50 ms and give up after a second.
const AWAIT_THE_CODE = "A unit test never waits on real time: await what the code does, or move a clock the test holds."
const REAL_TIME_WAITS = [
  { selector: "CallExpression[callee.object.name='expect'][callee.property.name='poll']", message: AWAIT_THE_CODE },
  { selector: "CallExpression[callee.object.name='vi'][callee.property.name=/^(waitFor|waitUntil)$/]", message: AWAIT_THE_CODE },
  { selector: "CallExpression[callee.name=/^(setTimeout|setInterval)$/]", message: AWAIT_THE_CODE }
]

// What starts a core or makes its data folder with nothing arranged for their end: a test that fails, or whose time
// runs out during the start, would leave both. One file of the app's tests arranges the end first, and may import these.
const OWN_TEST_CORE = "apps/desktop/tests/ownTestCore.ts"
const UNARRANGED_STARTS = {
  name: "@kuroko/core/testing",
  importNames: ["startTestCore", "tempHome"],
  message: "A test of the app takes its core from ownTestCore and its data folder from ownTempHome: both have gone when the test finishes."
}

// An import() whose path is not written out cannot be checked against any pattern.
const UNREADABLE_IMPORT = {
  selector: "ImportExpression[source.type!='Literal']",
  message: "Write the path of an import() out as a string, so that the lint can check it."
}

// no-restricted-imports reads import and export statements only, so the same patterns are also given to
// no-restricted-syntax for import() expressions. A slash inside a selector's regular expression takes a backslash.
function refuseImports(patterns, ...otherSyntax) {
  const expressions = patterns.map(({ regex, message }) => ({
    selector: `ImportExpression[source.value=/${regex.replaceAll("/", String.raw`\/`)}/]`,
    message
  }))
  return {
    "no-restricted-imports": ["error", { patterns }],
    // A rule's options here replace the ones set for every file, so those are repeated.
    "no-restricted-syntax": ["error", ...RESTRICTED_SYNTAX, UNREADABLE_IMPORT, ...expressions, ...otherSyntax]
  }
}

/** The shell's refusals of imports: the interface's code as `interfaceCode` finds it, the core's internals, every way out but `own`. */
function shellImports(interfaceCode, own) {
  const ways = [interfaceCode, SHELL_PACKAGES, ...WAYS_OUT.filter((pattern) => pattern !== own)]
  return refuseImports(ways, ELECTRON_NET, { selector: taken(LOADERS), message: USE_IMPORT })
}

/** The globals that reach the network, refused to a file of the shell but `own`. */
function shellGlobals(own) {
  const globals = NETWORK_GLOBALS.filter((name) => name !== own).map((name) => ({ name, message: ONLY_THE_SIGN_IN }))
  return { "no-restricted-globals": ["error", { checkGlobalObject: true, globalObjects: ["global"], globals }] }
}

/** What the shell may not read as a member: Electron's client, from the module however it was taken, and the loaders of modules. */
function shellMembers() {
  const loaders = LOADERS.map((property) => ({ property, message: USE_IMPORT }))
  return { "no-restricted-properties": ["error", { property: "net", message: ONLY_THE_SIGN_IN }, ...loaders] }
}

/**
 * What each part of packages/core/src may import from the rest of it. A part is a folder, or a file directly in
 * src named without its extension; a part with no row may import only itself.
 */
const CORE_LAYERS = {
  platform: { only: [] },
  connectors: { only: ["platform"] },
  store: { only: ["platform"] },
  models: { only: ["platform", "store"] },
  index: { only: ["platform", "store", "models"] },
  ledger: { only: ["platform", "store", "models"] },
  ingest: { only: ["platform", "store", "models", "connectors", "index", "ledger"] },
  answer: { only: ["platform", "store", "models", "index", "ledger"] },
  live: { only: ["platform", "store", "models", "answer"] },
  // What other processes import to reach a running core: it goes over the socket, so the core's internals stay out of it.
  client: { only: ["platform"] },
  // What a benchmark in the evaluation code takes of the core under the package's name: it hands parts on, and wires nothing.
  bench: { only: ["platform", "store", "models", "index", "ingest"] },
  // The wiring: no row above lists it, and it stays clear of the test doubles, which never ship.
  server: { except: ["testing"] },
  cli: { except: ["testing"] },
  main: { except: ["testing"] },
  entry: { except: ["testing"] },
  // The two files a process starts from: the core's own and the command line's.
  bin: { except: ["testing"] },
  // The test doubles stand in for seams, so they stay clear of whatever starts or serves a real core.
  testing: { except: ["server", "cli", "main", "entry", "bin"] }
}

// Each model SDK with its adapter: the one file that may import it, where it is handed the Http seam's fetch. No list
// of imports can see what a library is given once it is imported, so every other file is refused the SDK outright.
const MODEL_SDKS = [
  { library: "openai", adapter: `${CORE_SRC}/models/openai.ts` },
  { library: "@anthropic-ai/sdk", adapter: `${CORE_SRC}/models/anthropic.ts` }
]

// Each library that parses a stranger's file, with the one file that may import it: that file runs only in a worker
// thread, where a hostile file meets the thread's bounds and not the core's.
const THREAD_LIBRARIES = [{ library: "unpdf", file: `${CORE_SRC}/connectors/localfs/pdfText.ts` }]

// chrono-node reads the clock when it is not handed the day it counts from, which no list of imports can see: one file may import
// it, and that file always hands it the day.
const DATE_LIBRARY = { library: "chrono-node/en", file: `${CORE_SRC}/ledger/dates.ts` }

// The libraries the core may import besides Node's own modules. A model SDK or a thread's library joins them only through
// a table above.
const CORE_LIBRARIES = [
  ...["@kuroko/protocol", "sqlite-vec", "ws", "zod", DATE_LIBRARY.library],
  ...MODEL_SDKS.map(({ library }) => library),
  ...THREAD_LIBRARIES.map(({ library }) => library)
]

// The built-in modules that leave time, randomness, the network and other processes alone, with their subpaths.
// Every other one is platform/'s only: a list of the dangerous ones would miss the next one Node adds.
const INERT_BUILTINS = ["crypto", "fs", "os", "path", "sqlite", "url", "util"]
const BARE_BUILTINS = builtinModules.filter((name) => !name.startsWith("node:"))

/** The refusal of every model SDK to a file that is not its adapter; `adapter` is the file itself when it is one. */
function refuseModelSdks(adapter) {
  return MODEL_SDKS.filter((sdk) => sdk.adapter !== adapter).map((sdk) => ({
    target: `^${sdk.library}(/.*)?$`,
    message: `Only ${sdk.adapter} may import ${sdk.library}: there the SDK is handed the Http seam's fetch.`
  }))
}

/** The refusal of every thread's library to a file that is not the one that runs it; `file` is that file itself when it is one. */
function refuseThreadLibraries(file) {
  return THREAD_LIBRARIES.filter((entry) => entry.file !== file).map((entry) => ({
    target: `^${entry.library}(/.*)?$`,
    message: `Only ${entry.file} may import ${entry.library}: it runs in a worker thread.`
  }))
}

/** What a file of the core's source is refused from outside the core; `file` is the file itself when it owns a library above. */
function coreImports(file) {
  return [
    "error",
    { target: "^electron(/|$)", message: "The core runs without Electron." },
    { target: "^apps/", message: "The core never imports from an app." },
    { target: "^(@kuroko/evals|packages/evals)(/|$)", message: "The core never imports the evaluation code." },
    // By its own name the core could reach its test doubles from code that ships.
    { target: "^@kuroko/core(/|$)", message: "Code inside the core imports its own files by relative path." },
    ...refuseModelSdks(file),
    ...refuseThreadLibraries(file),
    ...(file === DATE_LIBRARY.file
      ? []
      : [
          {
            target: "^chrono-node(/.*)?$",
            message: `Only ${DATE_LIBRARY.file} may import chrono-node: there it is always handed the day it counts from, so it reads no clock.`
          }
        ]),
    {
      // Everything else must be on the list: the core's own source and manifest, a built-in module, or a listed library.
      target: `^(?!${CORE_SRC}(/|$)|packages/core/package\\.json$|node:|(${[...BARE_BUILTINS, ...CORE_LIBRARIES].join("|")})$)`,
      message: `The core may import only its own source files, Node's built-in modules and ${CORE_LIBRARIES.join(", ")}.`
    }
  ]
}

const USE_CLOCK = "Only platform/ may read the clock or set a timer: use the Clock seam."
const USE_ZONE = "Only platform/ may read the Mac's time zone, or a time in it: use the Clock seam."
const USE_RANDOM = "Only platform/ may draw random numbers: use the Random seam."
const USE_HTTP = "Only platform/ may reach the network: use the Http seam."
const USE_WEBSOCKETS = "Only platform/ may open a socket: use the WebSockets seam."
const USE_FOLDER_WATCH = "Only platform/ may watch a folder: use the FolderWatch seam."
const USE_NAMES = "Reach it by its own name, not through the global object: the rules here read names."
const USE_LOGGER = "Only the command line writes to its process's streams: everything else goes through the Logger seam."
const USE_IMPORT = "Load modules with import and a plain string, so the import rules can judge what is loaded."
const USE_WIRING =
  "Only the wiring builds the real seams and takes a data folder: everything else is handed a clock, a random source and a network client."
const USE_RECORDER =
  "Only the recorder, the testing entry, and the recorder's and platform/'s tests may import what opens a session with a real source."

const TIMERS = ["setTimeout", "setInterval", "setImmediate", "clearTimeout", "clearInterval", "clearImmediate"]
// What reads the time zone the process runs in, or a time in it: a day is read in the Mac's zone by its name, through the clock.
const LOCAL_TIME = [
  "getTimezoneOffset",
  ...["FullYear", "Month", "Date", "Day", "Hours", "Minutes", "Seconds", "Milliseconds"].map((part) => `get${part}`),
  ...["FullYear", "Month", "Date", "Hours", "Minutes", "Seconds", "Milliseconds"].map((part) => `set${part}`),
  ...["toLocaleString", "toLocaleDateString", "toLocaleTimeString", "toDateString", "toTimeString"],
  "resolvedOptions"
]
const CRYPTO_RANDOM = ["randomUUID", "getRandomValues", "randomBytes", "randomInt", "randomFill", "randomFillSync"]
// What watches a folder or a file. node:fs stays among the inert modules for all it does besides, so these are refused by name.
const FOLDER_WATCHERS = ["watch", "watchFile", "unwatchFile"]
// What the recorder wraps the real HTTP seam in: each reaches the network as createHttp does, and is kept as closely.
const RECORDER_NETWORK = ["liveNetwork", "recordingHttp"]
// What opens a session with a source on that network, and the command whose record and probe open one: each reaches the
// source's own hosts. Their files are kept by path as well, since record and probe are names other objects have too.
const SESSION_OPENERS = ["openSession", "runRecorder"]
const SESSION_FILES = { target: `^${CORE_SRC}/testing/recorder/(session|record|probe|command)(\\.[cm]?[jt]sx?)?$`, message: USE_RECORDER }
// What builds a real seam, a whole platform of them, or takes hold of a data folder and its socket.
const REAL_SEAMS = [
  ...["systemClock", "entropySeed", "monitorLoopDelay", "fileLogger", "createHttp", "createWebSockets", "createPlatform"],
  "tmutilTimeMachine",
  "nodeFolderWatch",
  "createWorkers",
  ...RECORDER_NETWORK,
  ...SESSION_OPENERS
]
const FOLDER_AND_SOCKET = ["lockHome", "clearStaleSocket", "listenUnixSocket", "connectUnixSocket"]
const WIRING = [...REAL_SEAMS, ...FOLDER_AND_SOCKET]
// What loads a module from a string the import rules never see.
const LOADERS = ["createRequire", "getBuiltinModule", "require"]

const GLOBAL_OBJECT = "/^(globalThis|global)$/"

/** A pattern that matches any one of the names, whole. */
function anyOf(names) {
  return `/^(${names.join("|")})$/`
}

/** A selector for a member of the global object that has one of the names, written with a dot or with brackets. */
function viaGlobalObject(names) {
  return `MemberExpression[object.name=${GLOBAL_OBJECT}]:matches([property.name=${anyOf(names)}], [property.value=${anyOf(names)}])`
}

/**
 * A selector for the names being imported or re-exported, from the modules whose specifier matches `source` or from
 * anywhere. Taking them as properties is no-restricted-properties' business; this covers the forms that rule cannot see.
 */
function taken(names, source) {
  const from = source === undefined ? "" : `[source.value=${source}]`
  // A name in an import or export list is an identifier, or a string when it is written in quotes.
  const named = (member) => `:matches([${member}.name=${anyOf(names)}], [${member}.value=${anyOf(names)}])`
  return [
    `ImportDeclaration${from} > ImportSpecifier${named("imported")}`,
    `ExportNamedDeclaration[source]${from} > ExportSpecifier${named("local")}`
  ].join(", ")
}

const SEAM_GLOBALS = {
  checkGlobalObject: true,
  // Node's own name for the global object, beside the three the rule knows.
  globalObjects: ["global"],
  globals: [
    ...["performance", ...TIMERS].map((name) => ({ name, message: USE_CLOCK })),
    ...["fetch", "XMLHttpRequest", "EventSource"].map((name) => ({ name, message: USE_HTTP })),
    { name: "WebSocket", message: USE_WEBSOCKETS }
  ]
}

const SEAM_PROPERTIES = [
  { object: "Date", property: "now", message: USE_CLOCK },
  { object: "process", property: "hrtime", message: USE_CLOCK },
  { object: "process", property: "uptime", message: USE_CLOCK },
  { object: "AbortSignal", property: "timeout", message: USE_CLOCK },
  { object: "Intl", property: "DateTimeFormat", message: USE_ZONE },
  ...LOCAL_TIME.map((property) => ({ property, message: USE_ZONE })),
  { object: "Math", property: "random", message: USE_RANDOM },
  ...CRYPTO_RANDOM.map((property) => ({ property, message: USE_RANDOM })),
  ...FOLDER_WATCHERS.map((property) => ({ property, message: USE_FOLDER_WATCH }))
]

const SEAM_SYNTAX = [
  { selector: "NewExpression[callee.name='Date'][arguments.length=0]", message: `'new Date()' reads the clock. ${USE_CLOCK}` },
  { selector: "CallExpression[callee.name='Date']", message: `'Date()' reads the clock. ${USE_CLOCK}` },
  {
    selector: "NewExpression[callee.name='Date'][arguments.length>1]",
    message: `'new Date(year, month, …)' reads a time in the Mac's zone. ${USE_ZONE}`
  },
  // The rules above know these objects by name, so each has to be named where it is used.
  { selector: viaGlobalObject(["Date", "Math", "crypto", "process", "AbortSignal", "Intl"]), message: USE_NAMES },
  {
    selector: `VariableDeclarator[init.name=${GLOBAL_OBJECT}], AssignmentExpression[right.name=${GLOBAL_OBJECT}]`,
    message: `The global object may not be copied or taken apart. ${USE_NAMES}`
  },
  {
    selector: taken(CRYPTO_RANDOM, "/^(node:)?crypto$/"),
    message: `The random functions of node:crypto may not be imported or passed on here. ${USE_RANDOM}`
  },
  {
    selector: "ExportAllDeclaration[source.value=/^(node:)?crypto$/]:not([exported])",
    message: `Re-exporting all of node:crypto passes its random functions on. ${USE_RANDOM}`
  },
  { selector: taken(FOLDER_WATCHERS, "/^(node:)?fs(\\/promises)?$/"), message: USE_FOLDER_WATCH }
]

const STREAM_PROPERTIES = ["stdout", "stderr"].map((property) => ({ object: "process", property, message: USE_LOGGER }))
const STREAM_SYNTAX = [{ selector: viaGlobalObject(["console"]), message: USE_LOGGER }]

/**
 * The three restriction rules for one kind of file, built whole: ESLint keeps a single setting per rule and file.
 * `seams` adds time, randomness and the network; `streams` the process's output; `wiring` the names only the wiring uses.
 */
function restrict({ seams = false, streams = false, wiring = [] }) {
  return {
    "no-restricted-globals": seams ? ["error", SEAM_GLOBALS] : "off",
    "no-restricted-properties": [
      "error",
      ...(seams ? SEAM_PROPERTIES : []),
      ...(streams ? STREAM_PROPERTIES : []),
      ...LOADERS.map((property) => ({ property, message: USE_IMPORT })),
      ...wiring.map((property) => ({ property, message: USE_WIRING }))
    ],
    "no-restricted-syntax": [
      "error",
      ...RESTRICTED_SYNTAX,
      ...(seams ? SEAM_SYNTAX : []),
      ...(streams ? STREAM_SYNTAX : []),
      { selector: taken(LOADERS), message: USE_IMPORT },
      ...(wiring.length > 0 ? [{ selector: taken(wiring), message: USE_WIRING }] : [])
    ]
  }
}

// The modules only platform/ may import. The last pattern is every built-in that is not known to be inert.
const SEAM_MODULES = [
  { target: "^(node:)?(timers|timers/promises|perf_hooks)$", message: USE_CLOCK },
  { target: "^(node:)?(http|https|http2)$", message: USE_HTTP },
  { target: "^ws(/.*)?$", message: USE_WEBSOCKETS },
  { target: "^(node:)?(net|tls|dgram)$", message: "Only platform/ may open a socket: use the Http or WebSockets seam." },
  {
    target: `^(?!(node:)?(${INERT_BUILTINS.join("|")})(/.*)?$)(node:.+|${BARE_BUILTINS.join("|")})$`,
    message: `Only platform/ may import this Node module. Any other file may import ${INERT_BUILTINS.join(", ")}.`
  }
]
// Where no list of libraries applies, what reaches the network has to be named: the HTTP client that ships with Node,
// and the model SDKs.
const UNLISTED_CLIENTS = [{ target: "^undici(/.*)?$", message: USE_HTTP }, ...refuseModelSdks()]

// The module an import names when it is written as a string or as a template with nothing in it, else undefined.
function specifierOf(source) {
  if (source.type === "Literal" && typeof source.value === "string") return source.value
  if (source.type === "TemplateLiteral" && source.expressions.length === 0) return source.quasis[0].value.cooked
  return undefined
}

/**
 * Visits the module named by every import, re-export and import() whose module can be read from the source text,
 * calling `judge` with the node and the name.
 */
function onImports(judge) {
  const visit = (node) => {
    const specifier = specifierOf(node)
    if (specifier !== undefined) judge(node, specifier)
  }
  // A string that is some node's `source` is the module of an import, a re-export, or an import() call or type.
  return { "Literal.source": visit, "ImportExpression > TemplateLiteral.source": visit }
}

/** Where an import points: the path from the repository root for a relative specifier, or the specifier itself. */
function importTarget(filename, specifier) {
  if (!specifier.startsWith(".")) return specifier
  return path.relative(ROOT, path.resolve(path.dirname(filename), specifier))
}

/** The part of the core a repository path is in, or undefined for a path outside packages/core/src. */
function corePart(repoPath) {
  if (repoPath !== CORE_SRC && !repoPath.startsWith(`${CORE_SRC}/`)) return undefined
  return repoPath
    .slice(CORE_SRC.length + 1)
    .split("/")[0]
    .replace(/\.[cm]?[jt]sx?$/, "")
}

/** Reports an import that points at a forbidden target; each option pairs a `target` pattern with a `message`. */
function forbidImports(context) {
  const forbidden = context.options.map(({ target, message }) => ({ pattern: new RegExp(target), message }))
  return onImports((node, specifier) => {
    const target = importTarget(context.filename, specifier)
    const reason = forbidden.find(({ pattern }) => pattern.test(target))?.message
    if (reason) context.report({ node, message: `'${specifier}' may not be imported here. ${reason}` })
  })
}

/** Reports an import from a part of the core that the importing file's part may not use; its option is the table. */
function enforceCoreLayers(context) {
  const [layers] = context.options
  const part = corePart(path.relative(ROOT, context.filename))
  const row = Object.hasOwn(layers, part) ? layers[part] : { only: [] }
  const allowance = row.except ? `anything but ${row.except.join(", ")}` : `only ${row.only.join(", ") || "itself"}`
  return onImports((node, specifier) => {
    const target = corePart(importTarget(context.filename, specifier))
    if (target === undefined || target === part) return
    if (row.except ? !row.except.includes(target) : row.only.includes(target)) return
    context.report({ node, message: `'${specifier}' may not be imported here. In the core, ${part} may import ${allowance}.` })
  })
}

/** Reports an import() whose module is worked out at run time, which no import rule can judge. */
function requireStaticImports(context) {
  return {
    ImportExpression(node) {
      if (specifierOf(node.source) === undefined)
        context.report({ node: node.source, message: `import() must name its module. ${USE_IMPORT}` })
    }
  }
}

/** Reports a doc comment that another comment follows: code put under it, with a comment of its own, parted it from what it describes. */
function keepDocComments(context) {
  const { sourceCode } = context
  return {
    Program() {
      for (const comment of sourceCode.getAllComments()) {
        if (comment.type !== "Block" || !comment.value.startsWith("*")) continue
        const next = sourceCode.getTokenAfter(comment, { includeComments: true })
        if (next?.type !== "Block" && next?.type !== "Line") continue
        const message = "Another comment follows this doc comment, so it describes nothing. Put it directly over what it describes."
        context.report({ loc: comment.loc, message })
      }
    }
  }
}

// One check under two names: a file can fall under both, and ESLint keeps one set of options per rule name.
const KUROKO_PLUGIN = {
  rules: {
    "package-imports": { meta: { schema: { type: "array" } }, create: forbidImports },
    "seam-imports": { meta: { schema: { type: "array" } }, create: forbidImports },
    "core-layers": { meta: { schema: [{ type: "object" }] }, create: enforceCoreLayers },
    "static-imports": { meta: { schema: [] }, create: requireStaticImports },
    "doc-comments": { meta: { schema: [] }, create: keepDocComments }
  }
}

export default tseslint.config(
  {
    ignores: [
      "**/node_modules/**",
      "**/out/**",
      "**/release/**",
      "**/test-results/**",
      // Generated by apps/desktop/scripts/i18n.mjs.
      "apps/desktop/src/shared/i18n/catalogs.ts"
    ]
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: {
      parserOptions: {
        // The promise rules below need types. A file takes them from the tsconfig that includes it; the files
        // named here are in no tsconfig, so they are checked against the base options every package extends.
        projectService: {
          allowDefaultProject: [
            "eslint.config.js",
            "vitest.config.ts",
            "apps/desktop/postcss.config.js",
            "apps/desktop/tailwind.config.js",
            "apps/desktop/scripts/i18n.mjs"
          ],
          defaultProject: "tsconfig.base.json"
        },
        tsconfigRootDir: ROOT
      }
    },
    plugins: { kuroko: KUROKO_PLUGIN },
    rules: {
      eqeqeq: "error",
      "no-var": "error",
      "prefer-const": "error",
      "no-restricted-syntax": ["error", ...RESTRICTED_SYNTAX],
      "kuroko/doc-comments": "error",
      // By default the rule lets @ts-expect-error through when a description follows it.
      "@typescript-eslint/ban-ts-comment": ["error", { "ts-expect-error": true }],
      "@typescript-eslint/consistent-type-imports": ["error", { fixStyle: "inline-type-imports" }],
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": "error",
      "@typescript-eslint/no-non-null-assertion": "error",
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }]
    }
  },
  {
    files: ["packages/**/*.{ts,tsx,mts,cts}"],
    rules: {
      // Code built from a string is code none of the rules below can read.
      "no-eval": "error",
      "no-new-func": "error"
    }
  },
  {
    files: ["packages/protocol/src/**"],
    rules: {
      "kuroko/package-imports": [
        "error",
        // Anything that is neither zod nor one of the package's own source files.
        { target: "^(?!zod$|packages/protocol/src/)", message: "The protocol package may import only zod and its own source files." }
      ]
    }
  },
  {
    files: [`${CORE_SRC}/**`],
    rules: { "kuroko/package-imports": coreImports(), "kuroko/core-layers": ["error", CORE_LAYERS] }
  },
  // An adapter is refused what every file of the core is, but for the SDK that is its own; so is a thread's library's file.
  ...MODEL_SDKS.map(({ adapter }) => ({ files: [adapter], rules: { "kuroko/package-imports": coreImports(adapter) } })),
  ...THREAD_LIBRARIES.map(({ file }) => ({ files: [file], rules: { "kuroko/package-imports": coreImports(file) } })),
  { files: [DATE_LIBRARY.file], rules: { "kuroko/package-imports": coreImports(DATE_LIBRARY.file) } },
  {
    // The test harness starts a whole core, so it alone among the test doubles may import main.ts.
    files: [`${CORE_SRC}/testing/core.ts`],
    rules: {
      "kuroko/core-layers": ["error", { ...CORE_LAYERS, testing: { except: CORE_LAYERS.testing.except.filter((part) => part !== "main") } }]
    }
  },
  {
    files: ["packages/evals/**"],
    rules: {
      "kuroko/package-imports": [
        "error",
        { target: "^apps/", message: "The evaluation code never imports from an app." },
        // A path into another package reaches files that package never offered, and breaks when they move.
        {
          target: "^packages/(core|protocol)(/|$)",
          message: "The evaluation code imports another package by its name, for what that package exports, never by a path into it."
        }
      ]
    }
  },
  {
    // Replays are deterministic only while nothing outside platform/ reaches time, randomness or the network.
    files: ["packages/*/src/**"],
    ignores: [PLATFORM],
    rules: restrict({ seams: true, streams: true, wiring: WIRING })
  },
  {
    files: [PLATFORM],
    rules: restrict({ streams: true })
  },
  {
    // The one place that builds the real seams and takes a data folder.
    files: [`${CORE_SRC}/main.ts`],
    rules: restrict({ seams: true, streams: true })
  },
  {
    // What other processes use to reach a core connects to its socket, and builds nothing else.
    files: [`${CORE_SRC}/client/index.ts`],
    rules: restrict({ seams: true, streams: true, wiring: WIRING.filter((name) => name !== "connectUnixSocket") })
  },
  {
    // A benchmark times real work, so the evaluation's command line builds the real clock, which it takes from the
    // core's `clock` entry, and hands it on; it hands record and probe to the recorder's command, and builds no other seam.
    files: ["packages/evals/src/cli.ts"],
    rules: restrict({ seams: true, streams: true, wiring: WIRING.filter((name) => name !== "systemClock" && name !== "runRecorder") })
  },
  {
    // The evaluation's answerer and grader ask a provider through a model runner of their own, built as the core builds its own. The
    // core's bench entry hands the Http seam's builder on, and one file of the evaluation builds it; neither builds another.
    files: [`${CORE_SRC}/bench.ts`, "packages/evals/src/answers/models.ts"],
    rules: restrict({ seams: true, streams: true, wiring: WIRING.filter((name) => name !== "createHttp") })
  },
  {
    // A recording is made by asking the source itself, so the recorder builds the real HTTP seam, around a network of
    // its own that keeps what was said. It is handed its clock, and builds no other seam.
    files: [`${CORE_SRC}/testing/recorder/live.ts`],
    rules: restrict({ seams: true, streams: true, wiring: WIRING.filter((name) => name !== "createHttp") })
  },
  {
    // What that file makes of the seam reaches the network too, so one file alone takes it: the one that opens a session
    // with a source, on an allow-list of its own.
    files: [`${CORE_SRC}/testing/recorder/session.ts`],
    rules: restrict({ seams: true, streams: true, wiring: WIRING.filter((name) => !RECORDER_NETWORK.includes(name)) })
  },
  {
    // A process's first file hands the command the streams of its own process.
    files: [`${CORE_SRC}/bin/**`],
    rules: restrict({ seams: true, wiring: WIRING })
  },
  {
    // A test may listen on a socket of its own and hold a folder's lock, but it builds no real seam.
    files: ["packages/*/test/**"],
    ignores: [PLATFORM_TESTS],
    rules: restrict({ seams: true, wiring: REAL_SEAMS })
  },
  {
    files: ["packages/*/src/**"],
    rules: { "no-console": "error", "kuroko/static-imports": "error" }
  },
  {
    // The protocol's source is left out: its own list already refuses every module but zod.
    files: [`${CORE_SRC}/**`],
    ignores: [PLATFORM],
    rules: { "kuroko/seam-imports": ["error", ...SEAM_MODULES, SESSION_FILES] }
  },
  {
    files: ["packages/evals/src/**", "packages/*/test/**"],
    ignores: [PLATFORM_TESTS],
    rules: { "kuroko/seam-imports": ["error", ...SEAM_MODULES, ...UNLISTED_CLIENTS, SESSION_FILES] }
  },
  {
    // The recorder opens its sessions, and the testing entry hands its command on. The two files that build and take the
    // recorder's network keep their own lines above.
    files: [`${CORE_SRC}/testing/recorder/**`, `${CORE_SRC}/testing/index.ts`],
    ignores: [`${CORE_SRC}/testing/recorder/live.ts`, `${CORE_SRC}/testing/recorder/session.ts`],
    rules: {
      ...restrict({ seams: true, streams: true, wiring: WIRING.filter((name) => !SESSION_OPENERS.includes(name)) }),
      "kuroko/seam-imports": ["error", ...SEAM_MODULES]
    }
  },
  {
    // The recorder's tests open sessions with a stand-in for a source, and build no real seam either.
    files: ["packages/core/test/testing/recorder/**"],
    rules: {
      ...restrict({ seams: true, wiring: REAL_SEAMS.filter((name) => !SESSION_OPENERS.includes(name)) }),
      "kuroko/seam-imports": ["error", ...SEAM_MODULES, ...UNLISTED_CLIENTS]
    }
  },
  {
    // The app's unit tests. Its tests of the whole app (e2e) start the real app, and have only the real clock to wait on.
    files: ["apps/desktop/tests/**"],
    rules: {
      "no-restricted-imports": ["error", { paths: [UNARRANGED_STARTS] }],
      "no-restricted-syntax": ["error", ...RESTRICTED_SYNTAX, ...REAL_TIME_WAITS]
    }
  },
  {
    files: [OWN_TEST_CORE],
    rules: { "no-restricted-imports": "off" }
  },
  {
    // Tool configuration files must default-export their settings.
    files: ["**/*.config.{js,mjs,ts,mts}"],
    rules: { "no-restricted-syntax": "off" }
  },
  {
    // Node's globals, for everything except the two parts of the desktop app below.
    ignores: [...INTERFACE, ...SHARED],
    languageOptions: { globals: globals.node }
  },
  {
    // The interface runs in sandboxed windows: no Node, Electron, shell or core code to import.
    files: INTERFACE,
    rules: refuseImports([ELECTRON, NODE_BUILT_INS, SHELL_CODE, WINDOW_PACKAGES], PROTOCOL_CODE)
  },
  {
    // A browser's globals for all of it but the worklet. A file is given the globals of every block that names it,
    // so the worklet is left out of this one.
    files: INTERFACE,
    ignores: WORKLET,
    languageOptions: { globals: globals.browser }
  },
  {
    // The audio thread has globals of its own and none of a window's. TypeScript checks the worklet against a
    // window's all the same, so here the lint is what refuses a name the thread lacks.
    files: WORKLET,
    languageOptions: { globals: globals.audioWorklet },
    rules: { "no-undef": "error" }
  },
  {
    // The shell and the interface both run this, so it is held to the limits of both.
    files: SHARED,
    languageOptions: { globals: globals["shared-node-browser"] },
    rules: refuseImports([ELECTRON, NODE_BUILT_INS, SHELL_CODE, INTERFACE_CODE, WINDOW_PACKAGES], PROTOCOL_CODE)
  },
  {
    files: SHELL,
    rules: { ...shellImports(INTERFACE_CODE), ...shellGlobals(), ...shellMembers() }
  },
  {
    files: SHELL_FOLDERS,
    rules: shellImports(INTERFACE_CODE_BESIDE_OWN)
  },
  // Each file the shell's ways out are kept to is allowed its own, and refused everything else the shell is.
  { files: [SIGN_IN_REQUEST], rules: shellGlobals("fetch") },
  { files: [SIGN_IN_LISTENER], rules: shellImports(INTERFACE_CODE_BESIDE_OWN, LISTENER) },
  { files: [FILE_VAULT_CHECK], rules: shellImports(INTERFACE_CODE_BESIDE_OWN, PROGRAMS) },
  { files: [DIAGNOSTICS_EXPORT], rules: shellImports(INTERFACE_CODE_BESIDE_OWN, PROGRAMS) }
)
