import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it, vi } from "vitest"
import { SETUP_ADDRESSES, setupLinkOpener } from "../src/main/setup/links"
import { SETUP_LINKS, type SetupLink } from "../src/shared/setup"

const SETUP_PAGES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../docs/setup")
const page = (name: string): string => fs.readFileSync(path.join(SETUP_PAGES, name), "utf8")

/** The pane of System Settings that lists what each app may do: the one address of the list that is no page on the web. */
const PRIVACY_PANE = "x-apple.systempreferences:com.apple.preference.security"

describe("the pages the setup guide opens", () => {
  it("are one for each name a window can send, and no other", () => {
    expect(Object.keys(SETUP_ADDRESSES).sort()).toEqual([...SETUP_LINKS].sort())
  })

  // A window names a page and the shell opens its address: every address is one written here, of one of two forms.
  it("are each a page reached over https, or a list of the privacy pane of System Settings", () => {
    const panes = SETUP_LINKS.filter((link) => !SETUP_ADDRESSES[link].startsWith("https://"))
    expect(panes).toEqual(["microphone-settings", "audio-settings"])
    expect(panes.map((link) => SETUP_ADDRESSES[link])).toEqual([
      `${PRIVACY_PANE}?Privacy_Microphone`,
      `${PRIVACY_PANE}?Privacy_ScreenCapture`
    ])
    for (const link of SETUP_LINKS.filter((one) => !panes.includes(one))) {
      const address = new URL(SETUP_ADDRESSES[link])
      expect([link, address.protocol, address.username, address.password]).toEqual([link, "https:", "", ""])
    }
  })

  // The set-up page of each source is where its link was read from its maker's own pages, and says what it fills in.
  it.each<[SetupLink, string]>([
    ["notion-tokens", "notion.md"],
    ["notion-connections", "notion.md"],
    ["google-client", "google.md"],
    ["google-apis", "google.md"],
    ["linear-keys", "linear.md"]
  ])("%s is the address the source's set-up page gives", (link, name) => {
    expect(page(name)).toContain(SETUP_ADDRESSES[link])
  })

  // The link fills Slack's form with the manifest the set-up page shows, which the core's own test holds to its connector.
  it("slack-app is the link of Slack's set-up page, with the same manifest filled in", () => {
    expect(page("slack.md").split("\n")).toContain(SETUP_ADDRESSES["slack-app"])
  })

  // The set-up page's link names an owner. The guide's leaves the owner to GitHub's form, where the user selects one.
  it("github-token is the link of GitHub's set-up page without an owner filled in", () => {
    const written = page("github.md")
      .split("\n")
      .find((line) => line.startsWith("https://github.com/settings/personal-access-tokens/new?"))
    expect(written).toBeDefined()
    expect(SETUP_ADDRESSES["github-token"]).toBe(written?.replace("target_name=<owner>&", ""))
    // Three permissions, each to read, and nothing that writes.
    const filled = new URL(SETUP_ADDRESSES["github-token"]).searchParams
    expect([...filled.keys()].sort()).toEqual(["description", "expires_in", "issues", "metadata", "name", "pull_requests"])
    expect([filled.get("issues"), filled.get("pull_requests"), filled.get("metadata")]).toEqual(["read", "read", "read"])
  })

  it("about each source is Kuroko's own set-up page of it, which is there to be read", () => {
    const about = SETUP_LINKS.filter((link) => link.startsWith("about-"))
    expect(about).toHaveLength(6)
    for (const link of about) {
      const [, name] = /^https:\/\/github\.com\/sl5035\/kuroko\/blob\/main\/docs\/setup\/([a-z]+\.md)$/.exec(SETUP_ADDRESSES[link]) ?? []
      expect([link, name !== undefined && fs.existsSync(path.join(SETUP_PAGES, name))]).toEqual([link, true])
    }
  })
})

describe("opening a page of the setup guide", () => {
  function opener(openExternal: (address: string) => Promise<void>) {
    const logged: unknown[][] = []
    const log =
      (level: string) =>
      (...line: unknown[]): void =>
        void logged.push([level, ...line])
    return { open: setupLinkOpener({ openExternal, logger: { info: log("info"), warn: log("warn") } }), logged }
  }

  it("opens the address of the page named, and answers that it did", async () => {
    const openExternal = vi.fn(async (_address: string) => {})
    const { open, logged } = opener(openExternal)

    expect(await open("openai-keys")).toBe(true)

    expect(openExternal).toHaveBeenCalledExactlyOnceWith("https://platform.openai.com/api-keys")
    expect(logged).toEqual([["info", "setup", "link_opened", { link: "openai-keys" }]])
  })

  it("answers that it did not when macOS could not open the page, and logs why", async () => {
    const { open, logged } = opener(async () => {
      throw new TypeError("no application is set to open the address")
    })

    expect(await open("audio-settings")).toBe(false)

    expect(logged).toEqual([["warn", "setup", "link_not_opened", { link: "audio-settings", error: "TypeError" }]])
  })
})
