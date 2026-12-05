import { describeIssues, RpcError } from "@kuroko/protocol"
import type { z } from "zod"
import type { Files } from "../platform/files"
import type { Connector } from "./contract"
import { createFixtureConnector, fixtureConfigSchema } from "./fixture/index"

/** What a connector is built from. */
export interface ConnectorOptions {
  /** Opens the folder a source's configuration names, as the platform's `files` does. */
  files(root: string): Files
  /** The account's configuration as it was stored or sent: it is checked here, against the source's own schema. */
  config: unknown
}

type Build = (options: ConnectorOptions) => Connector

/** Every source a connector exists for, with how its connector is built. */
const CONNECTORS: ReadonlyMap<string, Build> = new Map([["fixture", buildFixture]])

/** Builds a source's connector, or throws RpcError: `not_found` for a source that has none, `invalid_params` for a bad config. */
export function createConnector(source: string, options: ConnectorOptions): Connector {
  const build = CONNECTORS.get(source)
  if (build === undefined) {
    // The name may be a client's own text, so the message lists the sources there are instead of repeating it.
    throw new RpcError("not_found", `no connector exists for that source; the sources are: ${[...CONNECTORS.keys()].join(", ")}`)
  }
  return build(options)
}

function buildFixture({ files, config }: ConnectorOptions): Connector {
  const { path, batchSize } = validConfig("fixture", fixtureConfigSchema, config)
  return createFixtureConnector({ files: files(path), batchSize })
}

function validConfig<Config>(source: string, schema: z.ZodType<Config>, config: unknown): Config {
  const parsed = schema.safeParse(config)
  if (!parsed.success) throw new RpcError("invalid_params", `the ${source} connector's config is invalid: ${describeIssues(parsed.error)}`)
  return parsed.data
}
