import { RpcError } from "@kuroko/protocol"
import { describe, expect, it } from "vitest"
import { accountControls } from "../src/renderer/lib/sources"
import { listed, withAccount } from "./vaultAndCore"

const TOKEN = "made-up-token-of-a-source-account"

/** The method of the core's that each control of the core's own asks for, as a row asks it. */
const ASKED = {
  check: "sources.check",
  pause: "sources.pause",
  resume: "sources.resume",
  readAgain: "sources.syncNow"
} as const

type Control = keyof typeof ASKED

// A whole core that reads a scripted source in the fixture's place, with one account that is taken through every place an
// account can stand in. There each control is asked of the core, whether or not a row has it.
describe("the controls of an account's row, asked of a core", () => {
  it("are answered wherever the row has them, and the core refuses none but what the row leaves out", async () => {
    const { client, accountId } = await withAccount()
    await client.subscribe(["sources.changed"])
    const standing = async () => (await client.call("sources.list", {})).accounts[0]
    /** Whether the row has each control as the account stands when it is asked, and how the core answers it there. */
    const asked = async (...controls: Control[]): Promise<string[]> => {
      const said: string[] = []
      for (const control of controls) {
        const buttons = accountControls(await standing())?.buttons ?? []
        const offered = buttons.some((button) => button.control === control && !button.off)
        const answer = await client.call(ASKED[control], { accountId }).then(
          () => "ok",
          (err: unknown) => (err instanceof RpcError ? err.code : "thrown")
        )
        said.push(`${control}: ${offered ? "offered" : "left out"}, ${answer}`)
        // A check that was asked for has ended before anything more is asked.
        if (control === "check") await listed(client, ([account]) => !account.checking)
      }
      return said
    }

    // Not set up, and never checked.
    await client.call("sources.setSecret", { accountId, slot: "token", value: TOKEN })
    expect(await asked("pause", "resume", "readAgain", "check")).toEqual([
      "pause: left out, conflict",
      "resume: left out, conflict",
      "readAgain: left out, conflict",
      "check: offered, ok"
    ])
    // Not set up, after a check that passed.
    expect((await standing()).check?.answer?.problem).toBeNull()
    expect(await asked("pause", "resume", "readAgain", "check")).toEqual([
      "pause: left out, conflict",
      "resume: left out, conflict",
      "readAgain: left out, conflict",
      "check: offered, ok"
    ])
    // Set up and reading: the core takes a resume there, which changes nothing.
    await client.call("sources.configure", { accountId, containers: [], since: null })
    expect(await asked("resume", "readAgain", "check", "pause")).toEqual([
      "resume: left out, ok",
      "readAgain: offered, ok",
      "check: offered, ok",
      "pause: offered, ok"
    ])
    // Paused: the core takes a pause there, which changes nothing.
    expect((await standing()).status).toBe("paused")
    expect(await asked("pause", "readAgain", "check", "resume")).toEqual([
      "pause: left out, ok",
      "readAgain: left out, conflict",
      "check: offered, ok",
      "resume: offered, ok"
    ])
    expect((await standing()).status).toBe("connected")
  })
})
