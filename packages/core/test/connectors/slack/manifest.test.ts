import fs from "node:fs"
import path from "node:path"
import { Ajv } from "ajv"
import { describe, expect, test } from "vitest"
import { z } from "zod"
import { slackManifest } from "../../../src/connectors/slack/manifest"

// Slack's own schema for manifests of version 1, as its repository slackapi/manifest-schema holds it at the tag v0.7.0. It
// holds words of Slack's beside JSON Schema's, which a strict compile refuses, and formats this validator knows none of.
const SCHEMA = fs.readFileSync(path.resolve(import.meta.dirname, "vendor/manifest.schema.1.0.0.json"), "utf8")
const validate = new Ajv({ strict: false, validateFormats: false }).compile(z.record(z.string(), z.unknown()).parse(JSON.parse(SCHEMA)))

/** What the schema refuses in a manifest, each where it is and by which of its rules; nothing for one it takes. */
function refusals(manifest: unknown): string[] {
  validate(manifest)
  return (validate.errors ?? []).map(({ instancePath, keyword }) => `${instancePath} ${keyword}`)
}

const CHANNELS_ONLY = slackManifest({ directMessages: false })
const WITH_DIRECT_MESSAGES = slackManifest({ directMessages: true })
// The page that says how to connect Slack: it gives each manifest to paste, and as a link that fills in Slack's own form.
const SETUP_PAGE = path.resolve(import.meta.dirname, "../../../../../docs/setup/slack.md")

/** The address that opens Slack's form for a new app with the manifest filled in, as Slack's page on manifests writes it. */
function linkTo(manifest: object): string {
  return `https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(JSON.stringify(manifest))}`
}

describe("the manifest a user makes their own Slack app from", () => {
  test("is valid against Slack's published schema, with direct messages and without", () => {
    expect(refusals(CHANNELS_ONLY)).toEqual([])
    expect(refusals(WITH_DIRECT_MESSAGES)).toEqual([])
  })

  test("is held to a schema that refuses a key Slack does not know, a name over 35 characters and a description over 140", () => {
    const { display_information: words, settings } = CHANNELS_ONLY
    expect(refusals({ ...CHANNELS_ONLY, settings: { ...settings, polling: true } })).toEqual(["/settings additionalProperties"])
    expect(refusals({ ...CHANNELS_ONLY, display_information: { ...words, name: "n".repeat(36) } })).toEqual([
      "/display_information/name maxLength"
    ])
    expect(refusals({ ...CHANNELS_ONLY, display_information: { ...words, description: "d".repeat(141) } })).toEqual([
      "/display_information/description maxLength"
    ])
    expect(refusals({ ...CHANNELS_ONLY, display_information: { name: "n".repeat(35), description: "d".repeat(140) } })).toEqual([])
  })

  // The schema takes any text of up to 50 characters for a scope, so each name is written here as Slack's reference spells it.
  test("asks for the five user scopes of channels and people, and the four of direct messages only where the account reads them", () => {
    const channels = ["channels:history", "groups:history", "channels:read", "groups:read", "users:read"]
    expect(CHANNELS_ONLY.oauth_config).toStrictEqual({ scopes: { user: channels } })
    expect(WITH_DIRECT_MESSAGES.oauth_config).toStrictEqual({
      scopes: { user: [...channels, "im:history", "mpim:history", "im:read", "mpim:read"] }
    })
  })

  test("makes an app with no bot, no Socket Mode, no events and a token that never rotates, under Kuroko's name", () => {
    for (const manifest of [CHANNELS_ONLY, WITH_DIRECT_MESSAGES]) {
      expect(manifest).not.toHaveProperty("features")
      expect(manifest.settings).not.toHaveProperty("event_subscriptions")
      expect(manifest.settings).toStrictEqual({ org_deploy_enabled: false, socket_mode_enabled: false, token_rotation_enabled: false })
      expect(manifest._metadata).toStrictEqual({ major_version: 1 })
      expect(manifest.display_information).toStrictEqual({
        name: "Kuroko (personal)",
        description: "Reads the conversations I choose into Kuroko on my own Mac. Read-only."
      })
    }
  })

  test("is what the setup page gives to paste and as a link, the one without direct messages first", () => {
    const page = fs.readFileSync(SETUP_PAGE, "utf8")
    const pasted = [...page.matchAll(/^```json\n([\s\S]*?)\n```$/gm)].map(([, json = ""]): unknown => JSON.parse(json))
    const linked = page.match(/https:\/\/api\.slack\.com\/apps\?new_app=1&manifest_json=\S+/g) ?? []

    expect(pasted).toStrictEqual([CHANNELS_ONLY, WITH_DIRECT_MESSAGES])
    expect(linked).toStrictEqual([CHANNELS_ONLY, WITH_DIRECT_MESSAGES].map(linkTo))
  })
})
