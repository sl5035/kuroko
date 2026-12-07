import fs from "node:fs"
import path from "node:path"
import { describe, expect, test } from "vitest"
import { scanRecordings, shapeProblems } from "../../src/testing/index"
import { recordingFiles } from "../../src/testing/recorder/scan"
import { ownTempHome } from "../platform/support"

describe("the committed recordings", () => {
  test("hold nothing shaped like a credential, no email address that is not made up, no set-cookie header and no keyed address", () => {
    expect(scanRecordings()).toEqual([])
  })

  // Without it the scan would pass by reading an empty folder.
  test("are found: the example source's written file is among them", () => {
    expect(recordingFiles()).toContain("example/written.json")
  })

  test("each have the shape of their responses beside them, wherever one was recorded", () => {
    expect(shapeProblems()).toEqual([])
  })
})

test("a file with a planted token fails the scan, and so does one with an address, a cookie or a keyed link", () => {
  const root = ownTempHome().home
  const files = {
    // Put together here, so that no file of the repository holds what a scan for secrets takes for a key.
    recorded: { body: `the key is ghp_${"Fixture0".repeat(5)}` },
    address: { body: "write to robin@mail.example.org" },
    cookie: { headers: { "Set-Cookie": "a=b" } },
    keyed: { body: "https://files.example.test/a.png?X-Amz-Signature=abc" },
    clean: { body: "ask robin@example.test" }
  }
  fs.mkdirSync(path.join(root, "example"))
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(root, "example", `${name}.json`), JSON.stringify(content))

  expect(scanRecordings(root)).toEqual([
    "example/address.json holds 1 email addresses that are not made up (of mail.example.org)",
    "example/cookie.json holds a set-cookie header",
    "example/keyed.json holds an address that carries a key in its query",
    "example/recorded.json holds a text shaped like a credential"
  ])
})
