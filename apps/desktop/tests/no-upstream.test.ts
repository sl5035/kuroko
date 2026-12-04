import { afterEach, describe, expect, it, vi } from "vitest"
import { CloudSync } from "../electron/services/cloud"
import { DeepgramSocket } from "../electron/services/deepgram"
import { Llm } from "../electron/services/llm"
import { PlanService } from "../electron/services/plan"
import { CLOUD_URL, type CloudAccount } from "../shared/cloud"
import { APP_TOKEN, RELAY_URL } from "../shared/relay"

/** The account service stand-ins: a stored account (or none), and the URLs the app would open. */
function cloudSync(account: CloudAccount | null, opened: string[] = []): CloudSync {
  return new CloudSync({
    settings: { get: () => ({ cloud: account }), deviceId: () => "device1234", onChange: () => () => {}, update: () => {} } as never,
    meetings: { on: () => {}, list: () => [] } as never,
    appVersion: "1.2.8",
    openExternal: async (url) => {
      opened.push(url)
    }
  })
}

// This build ships with no hosted relay and no account service: AI answers need the user's own key.
describe("no upstream services configured", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("ships no relay address, app token or account service", () => {
    expect(RELAY_URL).toBe("")
    expect(APP_TOKEN).toBe("")
    expect(CLOUD_URL).toBe("")
  })

  it("answers without an own key point to the own-key setup, and nothing is sent", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch")
    const llm = new Llm({ get: () => ({ ownKey: null, outputLanguage: "en" }) as never, deviceId: () => "device1234", appVersion: () => "1.2.8" })
    await expect(llm.chat([{ role: "user", content: "hi" }])).rejects.toThrow(/own API key/)
    await expect(llm.chat([{ role: "user", content: "hi" }], () => {})).rejects.toThrow(/own API key/)
    await expect(llm.vision("AAAA", "What is on screen?")).rejects.toThrow(/own API key/)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("there is no plan to read, so nothing is fetched", async () => {
    let called = false
    const plan = new PlanService({
      settings: { get: () => ({ cloud: { token: "tok" }, ownKey: null }) as never, deviceId: () => "device1234", appVersion: () => "1.2.8" },
      fetch: (async () => ((called = true), new Response("{}"))) as never
    })
    expect((await plan.refresh()).status).toBe("unknown")
    expect(called).toBe(false)
  })

  it("cloud transcription refuses to connect", async () => {
    await expect(new DeepgramSocket({ deviceId: "device1234", language: "en" }).connect()).rejects.toThrow(/not available/)
  })

  it("linking an account is refused and nothing is fetched", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch")
    await expect(cloudSync(null).linkStart()).rejects.toThrow(/not available/)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("an account linked by an earlier build is never contacted", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch")
    const opened: string[] = []
    const sync = cloudSync({ url: "https://old-account.example", token: "tok", userId: "u1", email: "a@example.com", linkedAt: 1 }, opened)
    await sync.start()
    await sync.syncNow()
    await sync.openWeb("billing")
    await sync.unlink()
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(opened).toEqual([])
  })
})
