import fs from "node:fs"
import path from "node:path"
import { describe, expect, test } from "vitest"
import { recordedSourcePath } from "../../../src/testing/index"
import { recordingFiles, recordingsRoot, scanRecordings, scanText } from "../../../src/testing/recorder/scan"
import { ownTempHome } from "../../platform/support"

// A key's shape is put together when the test runs, so that no file of the repository holds what a scan for secrets takes for one.
const TAIL = "Fixture0".repeat(5)
const CREDENTIAL = "holds a text shaped like a credential"
const COOKIE = "holds a set-cookie header"
const KEYED = "holds an address that carries a key in its query"

/** Writes a file under a folder, by its path from there, with the folders on the way to it. */
function filed(root: string, file: string, content: string): void {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
  fs.writeFileSync(path.join(root, file), content)
}

describe("scanText", () => {
  test("finds nothing in ordinary words, in a made-up address and in a version on a link", () => {
    expect(scanText("ask robin@example.test or git@github.example.test")).toEqual([])
    expect(scanText("robin@EXAMPLE.TEST")).toEqual([])
    expect(scanText("https://avatars.example.test/u/1?v=4")).toEqual([])
    expect(scanText("")).toEqual([])
  })

  test.each(["xoxb-", "xoxp-", "xapp-", "ghp_", "gho_", "github_pat_", "lin_api_", "ntn_", "secret_", "ya29."])(
    "takes %s and forty characters for a credential",
    (prefix) => {
      expect(scanText(`${prefix}${TAIL}`)).toEqual([CREDENTIAL])
    }
  )

  test("does not take a field's name or a hyphenated word for a credential", () => {
    expect(scanText("secret_scanning_push_protection")).toEqual([])
    expect(scanText("task-management-tooling")).toEqual([])
    expect(scanText("bearer tokens are")).toEqual([])
  })

  // The log's rule, as wide here as it is there: a title a source holds can run into it, and the pages on recording say so.
  test("takes the word token before a word of seven letters, and not of six, for a credential, as the log does", () => {
    expect(scanText("the token lapsed")).toEqual([])
    expect(scanText("the token expired")).toEqual([CREDENTIAL])
    expect(scanText("Token configuration")).toEqual([CREDENTIAL])
  })

  test("counts the addresses that are not made up and names their domains, never an address", () => {
    expect(scanText("first@example.com, second@EXAMPLE.com, third@mail.example.org, made@up.example.test")).toEqual([
      "holds 3 email addresses that are not made up (of example.com, mail.example.org)"
    ])
  })

  test("names each domain once, in lower case and sorted, whatever order the addresses came in", () => {
    expect(scanText("zoe@Zebra.example.org, amy@apple.example.org and zoe@zebra.example.org")).toEqual([
      "holds 3 email addresses that are not made up (of apple.example.org, zebra.example.org)"
    ])
  })

  // Two letters end a great many real addresses, a country's code or a name such as io; no address ends in one.
  test("finds an address whose last label has two letters, and none whose last label has one", () => {
    expect(scanText("write to maya@startup.io or theo@mail.example.de")).toEqual([
      "holds 2 email addresses that are not made up (of mail.example.de, startup.io)"
    ])
    expect(scanText("write to maya@startup.i")).toEqual([])
  })

  test("finds an address whose domain holds a hyphen or a digit", () => {
    expect(scanText("write to maya@my-company.com or theo@mail2.example.org")).toEqual([
      "holds 2 email addresses that are not made up (of mail2.example.org, my-company.com)"
    ])
  })

  test("finds an address whose part before the @ ends in a digit or a capital letter", () => {
    expect(scanText("write to maya2@mail.example.org or ROBIN@apple.example.org")).toEqual([
      "holds 2 email addresses that are not made up (of apple.example.org, mail.example.org)"
    ])
  })

  test("takes an address under another reserved name, or at a name that only ends like the made-up one, for one that is not made up", () => {
    expect(scanText("maya@tallybrook.example")).toEqual(["holds 1 email addresses that are not made up (of tallybrook.example)"])
    expect(scanText("nobody@mail.invalid")).toEqual(["holds 1 email addresses that are not made up (of mail.invalid)"])
    expect(scanText("robin@notexample.test")).toEqual(["holds 1 email addresses that are not made up (of notexample.test)"])
  })

  test("takes an address at a name that only begins like the made-up one for one that is not made up", () => {
    expect(scanText("write to maya@example.test.mail.org")).toEqual([
      "holds 1 email addresses that are not made up (of example.test.mail.org)"
    ])
  })

  test("does not take a real address before a full stop and the word Test for a made-up one", () => {
    expect(scanText("maya@mail.example.org.Test it tomorrow")).toEqual([
      "holds 1 email addresses that are not made up (of mail.example.org.test)"
    ])
  })

  test("takes git's address of a repository, and a private commit address, for addresses", () => {
    expect(scanText("git@github.com:northwind/app.git")).toEqual(["holds 1 email addresses that are not made up (of github.com)"])
    expect(scanText("12345+maya@users.noreply.github.com")).toEqual([
      "holds 1 email addresses that are not made up (of users.noreply.github.com)"
    ])
  })

  test("reads an address whose @ is written %40", () => {
    expect(scanText("mailto:maya%40mail.example.org")).toEqual(["holds 1 email addresses that are not made up (of mail.example.org)"])
    expect(scanText("mailto:robin%40example.test")).toEqual([])
    expect(scanText("a discount of 100%40.5 points")).toEqual([])
  })

  test("finds a set-cookie header whatever its case", () => {
    expect(scanText("Set-Cookie: a=b")).toEqual([COOKIE])
    expect(scanText('{"set-cookie":"a=b"}')).toEqual([COOKIE])
  })

  test.each([
    "?token=",
    "&key=",
    "?access_token=",
    "&jwt=",
    "?sig=",
    "&signature=",
    "?X-Amz-Signature=",
    "?api_key=",
    "?client_secret=",
    "?X-Goog-Signature=",
    "&amp;token=",
    "&amp;X-Amz-Signature="
  ])("finds a link that carries %s", (keyed) => {
    expect(scanText(`https://files.example.test/a.png${keyed}abc`)).toEqual([KEYED])
  })

  test.each(["?hub.verify_token=", "&oauth2_access_token=", "?oauth_consumer_key="])(
    "finds a link that carries %s: a name may hold a full stop, a digit or another _ before its ending",
    (keyed) => {
      expect(scanText(`https://files.example.test/a.png${keyed}abc`)).toEqual([KEYED])
    }
  )

  test("leaves a page's number, a version, a cursor and a word that only ends in key alone", () => {
    const queries = ["?page=2&per_page=100", "?monkey=1", "?v=4", "?pageToken=abc", "?syncToken=abc", "?per_page=100&after=abc"]

    for (const query of queries) expect(scanText(`https://api.example.test/v1/items${query}`), query).toEqual([])
  })

  // No source of today pages so: the one that does narrows the rule, with a test that names its parameter.
  test("takes a paging parameter written page_token for a key, and sort_key: the rule fails closed", () => {
    expect(scanText("https://api.example.test/v1/items?page_token=abc")).toEqual([KEYED])
    expect(scanText("https://api.example.test/v1/items?sort_key=name")).toEqual([KEYED])
  })

  test("gives every finding of a text, in a fixed order", () => {
    const text = `https://files.example.test/a.png?token=abc\nSet-Cookie: a=b\nwrite to maya@mail.example.org\nghp_${TAIL}`

    expect(scanText(text)).toEqual([CREDENTIAL, "holds 1 email addresses that are not made up (of mail.example.org)", COOKIE, KEYED])
  })
})

describe("recordingsRoot", () => {
  test("is the folder a recorded source is loaded from: the repository's own, or the root it is given", () => {
    const root = ownTempHome().home

    expect(recordingsRoot()).toBe(path.resolve(recordedSourcePath("example", "written"), "../.."))
    expect(recordingsRoot(root)).toBe(root)
  })
})

describe("scanRecordings", () => {
  test("reads every file under the folder, whatever its name, and names each finding by its file", () => {
    const root = ownTempHome().home
    filed(root, "example/recorded.json", JSON.stringify({ body: "ask robin@example.test" }))
    filed(root, "other/notes.txt", `the key is ghp_${TAIL}`)

    expect(recordingFiles(root)).toEqual(["example/recorded.json", "other/notes.txt"])
    expect(scanRecordings(root)).toEqual(["other/notes.txt holds a text shaped like a credential"])
  })

  test("reads a file directly in the folder, and one any number of folders down", () => {
    const root = ownTempHome().home
    filed(root, "notes", "Set-Cookie: a=b")
    filed(root, "example/older/first/recorded.json", JSON.stringify({ body: "write to robin@mail.example.org" }))

    expect(recordingFiles(root)).toEqual(["example/older/first/recorded.json", "notes"])
    expect(scanRecordings(root)).toEqual([
      "example/older/first/recorded.json holds 1 email addresses that are not made up (of mail.example.org)",
      "notes holds a set-cookie header"
    ])
  })

  test("a folder that is not there holds no file and no finding", () => {
    const root = path.join(ownTempHome().home, "absent")

    expect(recordingFiles(root)).toEqual([])
    expect(scanRecordings(root)).toEqual([])
  })
})
