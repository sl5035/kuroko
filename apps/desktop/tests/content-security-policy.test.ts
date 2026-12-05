import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { DEVELOPMENT_POLICY, DEVELOPMENT_POLICY_PLUGIN, withDevelopmentPolicy } from "../developmentPolicy"

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const PAGE = fs.readFileSync(path.join(APP_ROOT, "src/renderer/index.html"), "utf8")
const CAPTURE_PAGE = fs.readFileSync(path.join(APP_ROOT, "src/renderer/capture.html"), "utf8")

/** A policy as its directives: each one's name and the sources it allows. */
function directives(policy: string): Record<string, string[]> {
  const parts = policy.split(";").map((directive) => directive.trim().split(/\s+/))
  return Object.fromEntries(parts.filter(([name]) => name).map(([name, ...sources]) => [name, sources]))
}

function policyTextOf(html: string): string {
  return /<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]*)"/.exec(html)?.[1] ?? ""
}

// A build copies the page as it is, so this is the policy a window of the packaged app gets.
describe("the page's own content security policy", () => {
  const policy = directives(policyTextOf(PAGE))

  it("allows nothing to begin with, then the app's own script, stylesheet and fonts", () => {
    expect(policy["default-src"]).toEqual(["'none'"])
    expect(policy["script-src"]).toEqual(["'self'"])
    expect(policy["style-src"]).toEqual(["'self'"])
    expect(policy["font-src"]).toEqual(["'self'"])
  })

  it("lets the page connect to nothing", () => {
    expect(policy["connect-src"]).toEqual(["'none'"])
  })

  // default-src does not stand in for these two.
  it("lets the page set no base address and send no form anywhere", () => {
    expect(policy["base-uri"]).toEqual(["'none'"])
    expect(policy["form-action"]).toEqual(["'none'"])
  })

  it("names no source but the app's own files: no host, no scheme, nothing inline and no eval", () => {
    const sources = Object.values(policy).flat()
    expect(sources.filter((source) => source !== "'self'" && source !== "'none'")).toEqual([])
  })

  // A policy in a meta tag does not cover what the page loads before the tag.
  it("comes before everything the page loads", () => {
    const tag = PAGE.indexOf('http-equiv="Content-Security-Policy"')
    expect(tag).toBeGreaterThan(-1)
    expect(PAGE.search(/<(script|link|style|img|iframe)\b/)).toBeGreaterThan(tag)
  })
})

// The page that captures audio draws nothing. Its script, and the worklet that script loads, are all it takes.
describe("the capture page's own content security policy", () => {
  it("allows the app's own script and nothing else at all", () => {
    expect(directives(policyTextOf(CAPTURE_PAGE))).toEqual({
      "default-src": ["'none'"],
      "script-src": ["'self'"],
      "base-uri": ["'none'"],
      "form-action": ["'none'"]
    })
  })

  it("comes before everything the page loads", () => {
    const tag = CAPTURE_PAGE.indexOf('http-equiv="Content-Security-Policy"')
    expect(tag).toBeGreaterThan(-1)
    expect(CAPTURE_PAGE.search(/<(script|link|style|img|iframe)\b/)).toBeGreaterThan(tag)
  })

  it("gives way to the development server's policy as the other page's does", () => {
    expect(policyTextOf(withDevelopmentPolicy(CAPTURE_PAGE))).toBe(DEVELOPMENT_POLICY)
  })
})

describe("the policy for the page the development server serves", () => {
  const policy = directives(DEVELOPMENT_POLICY)

  it("takes the place of the page's own, and changes nothing else in the page", () => {
    const served = withDevelopmentPolicy(PAGE)
    expect(policyTextOf(served)).toBe(DEVELOPMENT_POLICY)
    expect(served.replace(DEVELOPMENT_POLICY, policyTextOf(PAGE))).toBe(PAGE)
  })

  // A build that carried it would give the packaged page the development server's allowances.
  it("is put in by the development server alone, never by a build", () => {
    expect(DEVELOPMENT_POLICY_PLUGIN.apply).toBe("serve")
    expect(DEVELOPMENT_POLICY_PLUGIN.transformIndexHtml).toBe(withDevelopmentPolicy)
  })

  it("still takes scripts from the server alone", () => {
    expect(policy["script-src"]).toEqual(["'self'"])
  })

  it("adds styles written into the page and connections to this computer, and names no other host", () => {
    expect(policy["style-src"]).toEqual(["'self'", "'unsafe-inline'"])
    const hosts = Object.values(policy)
      .flat()
      .flatMap((source) => /^[a-z]+:\/\/([^:/]+)/.exec(source)?.[1] ?? [])
    expect([...new Set(hosts)]).toEqual(["localhost"])
  })

  // The formatter decides how the tag is laid out, so the swap must not depend on it.
  it("finds the page's policy whether its tag is on one line or has an attribute on each", () => {
    const oneLine = `<head><meta http-equiv="Content-Security-Policy" content="default-src 'none'" /></head>`
    const split = `<head>\n  <meta\n    http-equiv="Content-Security-Policy"\n    content="default-src 'none'"\n  />\n</head>`
    expect(policyTextOf(withDevelopmentPolicy(oneLine))).toBe(DEVELOPMENT_POLICY)
    expect(policyTextOf(withDevelopmentPolicy(split))).toBe(DEVELOPMENT_POLICY)
  })

  it("is refused to a page that has no policy to replace", () => {
    expect(() => withDevelopmentPolicy("<html><head></head><body></body></html>")).toThrow(/Content-Security-Policy/)
  })
})
