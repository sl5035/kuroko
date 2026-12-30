import fs from "node:fs"
import path from "node:path"
import { describe, expect, onTestFinished, test } from "vitest"
import { codeId, codeOf, codeTitle, codeUrl, openCodeStore, type CodeHead, type CodeStore, type RepositoryRef } from "../../src/store/code"
import { openDatabase } from "../../src/store/database"
import { MemoryLogger } from "../../src/testing/index"
import { tempDir } from "./support"

const LEDGER: RepositoryRef = { accountId: "01JE0ACCT", repositoryId: "7001" }
const INVOICES: RepositoryRef = { accountId: "01JE0ACCT", repositoryId: "7002" }
const OTHERS: RepositoryRef = { accountId: "01JE0OTHER", repositoryId: "7001" }
const [A, B, C] = ["a".repeat(40), "b".repeat(40), "c".repeat(40)] as [string, string, string]
const AT = "2026-10-10T10:00:00.000Z"
const LATER = "2026-10-10T10:05:00.000Z"

/** A commit of the ledger's repository, but for what `rest` says of it. */
function head(rest: Partial<CodeHead> = {}): CodeHead {
  return {
    name: "tallybrook/ledger-service",
    url: "https://github.example/tallybrook/ledger-service",
    visibility: "private",
    branch: "main",
    commit: "1".repeat(40),
    committedAt: "2026-10-09T08:00:00.000Z",
    ...rest
  }
}

function opened(file = path.join(tempDir(), "code.db")) {
  const logger = new MemoryLogger()
  const code = openCodeStore({ file, logger })
  onTestFinished(() => code.close())
  return { code, file, logger }
}

/** Installs a commit of two files, one of which is no text. */
function install(code: CodeStore, ref: RepositoryRef, rest: Partial<CodeHead> = {}): void {
  code.keep(ref, [
    { blob: A, text: "export const LIMIT = 3\nexport const PAUSE_MS = 250\n" },
    { blob: B, text: null }
  ])
  const files = [
    { path: "src/limits.ts", blob: A },
    { path: "docs/logo.bmp", blob: B }
  ]
  code.install(ref, head(rest), files, AT)
}

describe("the copies of the code", () => {
  test("hold nothing at first", () => {
    const { code, logger } = opened()

    expect([code.copies(), code.standings(LEDGER.accountId), logger.records]).toEqual([[], [], []])
  })

  test("name which contents are still to be read, each once, and those of a repository of its own", () => {
    const { code } = opened()

    code.keep(LEDGER, [{ blob: A, text: "one" }])
    code.keep(LEDGER, [{ blob: B, text: null }])

    // A file that is no text was read all the same: it is not asked for again.
    expect(code.missing(LEDGER, [A, B, C, C])).toEqual([C])
    expect(code.missing(INVOICES, [A, B, C])).toEqual([A, B, C])
  })

  test("can be searched only once a commit is whole", () => {
    const { code } = opened()

    code.keep(LEDGER, [{ blob: A, text: "one" }])
    code.reading(LEDGER, { done: 1, total: 2 })
    expect(code.copies()).toEqual([])
    expect(code.standings(LEDGER.accountId)).toEqual([
      { ...LEDGER, committedAt: null, files: 0, checkedAt: null, reading: { done: 1, total: 2 }, error: null }
    ])

    install(code, LEDGER)
    expect(code.copies()).toEqual([{ id: 1, ...LEDGER, ...head() }])
    // The file that is no text is not counted: nothing can be found in it.
    expect(code.standings(LEDGER.accountId)).toEqual([
      { ...LEDGER, committedAt: head().committedAt, files: 1, checkedAt: AT, reading: null, error: null }
    ])
  })

  test("are replaced by a newer commit whole, and lose every content no file of it has", () => {
    const { code } = opened()
    install(code, LEDGER)

    code.keep(LEDGER, [{ blob: C, text: "export const LIMIT = 4\n" }])
    code.install(LEDGER, head({ commit: "2".repeat(40), committedAt: LATER }), [{ path: "src/limits.ts", blob: C }], LATER)

    expect(code.copies()).toMatchObject([{ id: 1, commit: "2".repeat(40), committedAt: LATER }])
    expect(code.missing(LEDGER, [A, B, C])).toEqual([A, B])
  })

  test("keep the commit they hold while a newer one is read and when its reading fails, and say so", () => {
    const { code } = opened()
    install(code, LEDGER)

    code.reading(LEDGER, { done: 3, total: 9 })
    expect(code.standings(LEDGER.accountId)).toMatchObject([{ files: 1, reading: { done: 3, total: 9 }, error: null }])
    code.failed(LEDGER, "forbidden")
    expect(code.standings(LEDGER.accountId)).toMatchObject([{ files: 1, reading: null, error: "forbidden" }])
    expect(code.copies()).toMatchObject([{ commit: "1".repeat(40) }])
    code.checked(LEDGER, LATER)
    expect(code.standings(LEDGER.accountId)).toMatchObject([{ files: 1, checkedAt: LATER, error: null }])
  })

  test("are told by the name of their repository, and to each account its own alone", () => {
    const { code } = opened()
    install(code, LEDGER)
    install(code, INVOICES, { name: "tallybrook/invoices" })
    install(code, OTHERS, { name: "quollworks/ledger" })

    expect(code.copies().map(({ name }) => name)).toEqual(["quollworks/ledger", "tallybrook/invoices", "tallybrook/ledger-service"])
    expect(code.standings(LEDGER.accountId).map(({ repositoryId }) => repositoryId)).toEqual(["7002", "7001"])
    expect(code.standings(OTHERS.accountId).map(({ repositoryId }) => repositoryId)).toEqual(["7001"])
  })

  test("are erased but for the ones named, with every word of theirs in the file and its log", () => {
    const { code, file } = opened()
    install(code, LEDGER)
    install(code, OTHERS)
    code.keep(INVOICES, [{ blob: C, text: "const quokka = 1" }])

    expect(code.keepOnly([OTHERS])).toBe(2)

    expect(code.copies().map(({ accountId }) => accountId)).toEqual([OTHERS.accountId])
    expect(code.missing(OTHERS, [A])).toEqual([])
    const bytes = [file, `${file}-wal`].filter((name) => fs.existsSync(name)).map((name) => fs.readFileSync(name, "latin1"))
    expect(bytes.some((held) => held.includes("LIMIT"))).toBe(true)
    expect(bytes.some((held) => held.includes("quokka"))).toBe(false)
    expect([code.keepOnly([OTHERS]), code.keepOnly([]), code.copies()]).toEqual([0, 1, []])
  })

  test("are there again when the file is opened again", () => {
    const { code, file } = opened()
    install(code, LEDGER)
    code.close()

    expect(opened(file).code.copies()).toEqual([{ id: 1, ...LEDGER, ...head() }])
  })

  test("are made anew where the file cannot be read, with a warning that holds nothing of it", () => {
    const file = path.join(tempDir(), "code.db")
    fs.writeFileSync(file, "quokka ".repeat(400))

    const { code, logger } = opened(file)

    expect(code.copies()).toEqual([])
    expect(logger.records).toMatchObject([{ level: "warn", scope: "store", event: "code_file_replaced" }])
    logger.assertNoContent(["quokka"])
  })

  test("are emptied when the file is one of another version, to be read again", () => {
    const { code, file } = opened()
    install(code, LEDGER)
    code.close()
    const db = openDatabase({ file, vecExtensionPath: null, logger: new MemoryLogger() })
    db.exec("PRAGMA user_version = 99")
    db.close()

    const { code: again, logger } = opened(file)

    expect([again.copies(), logger.records]).toEqual([[], []])
    install(again, LEDGER)
    expect(again.copies()).toHaveLength(1)
  })
})

describe("lines of code that were cited", () => {
  const CITED = { ...LEDGER, blob: A, from: 2, to: 2 }

  test("have an id that names no path and is read back as it was", () => {
    const id = codeId(CITED)

    expect(id).toBe(`code:01JE0ACCT:7001:${A}:2-2`)
    expect(codeOf(id)).toEqual(CITED)
  })

  test.each([
    "chunk-1",
    "code:",
    `code:01JE0ACCT:7001:${A}`,
    `code:01JE0ACCT:7001:${A}:2`,
    `code:01JE0ACCT:7001:zz:1-2`,
    ` ${codeId(CITED)}`
  ])("have no id like %j", (id) => {
    expect(codeOf(id)).toBeUndefined()
  })

  test("open for as long as a file of the copy has that content, at the address of the commit the copy holds", () => {
    const { code } = opened()
    install(code, LEDGER)

    expect(code.open(CITED)).toEqual({
      title: "src/limits.ts:2",
      url: `https://github.example/tallybrook/ledger-service/blob/${"1".repeat(40)}/src/limits.ts#L2`,
      text: "export const PAUSE_MS = 250",
      committedAt: "2026-10-09T08:00:00.000Z",
      visibility: "private"
    })
    expect(code.open({ ...CITED, from: 1, to: 9 })?.text).toBe("export const LIMIT = 3\nexport const PAUSE_MS = 250\n")
  })

  test("do not open once the file changed, in another repository, for a file that is no text, and while no copy is whole", () => {
    const { code } = opened()
    code.keep(INVOICES, [{ blob: A, text: "one" }])
    install(code, LEDGER)

    expect([code.open({ ...CITED, blob: B }), code.open({ ...CITED, repositoryId: "7002" }), code.open({ ...CITED, blob: C })]).toEqual([
      undefined,
      undefined,
      undefined
    ])
  })

  test("are named by their path and their lines, at an address that writes each part of the path", () => {
    const at = { url: "https://github.example/tallybrook/ledger-service", commit: "f00" }

    expect([codeTitle("a.ts", 3, 3), codeTitle("a.ts", 3, 9)]).toEqual(["a.ts:3", "a.ts:3-9"])
    expect(codeUrl(at, "src/[id]/page #1.ts", 3, 9)).toBe(
      "https://github.example/tallybrook/ledger-service/blob/f00/src/%5Bid%5D/page%20%231.ts#L3-L9"
    )
    // A page written in Markdown has no lines to go to unless it is asked for as text.
    expect(codeUrl(at, "README.md", 3, 3)).toBe("https://github.example/tallybrook/ledger-service/blob/f00/README.md?plain=1#L3")
  })
})
