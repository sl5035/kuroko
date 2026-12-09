import { describeIssues, isSourceName, RpcError, type SourceName, type SourceSecretSlot } from "@kuroko/protocol"
import { z } from "zod"
import type { Clock } from "../platform/clock"
import type { Files } from "../platform/files"
import type { Http, RateProfile } from "../platform/http"
import type { Logger } from "../platform/logger"
import type { WebSockets } from "../platform/websockets"
import { isoTimeSchema, type Connector } from "./contract"
import { createFixtureConnector, fixtureOptionsSchema } from "./fixture/index"

/** What an account is set to read. Every source takes an empty list of containers, which is "nothing chosen yet". */
export const accountConfigSchema = z.strictObject({
  /** The ids of the containers to read, each one the last check of the credential offered. */
  containers: z.array(z.string().min(1)),
  /** Nothing older than this is read; null reads everything. */
  since: isoTimeSchema.nullable(),
  /** The source's own options, by the schema its connector declares. */
  options: z.unknown()
})
export type AccountConfig = z.output<typeof accountConfigSchema>

/** What a connector is built from. */
export interface ConnectorOptions<S extends SourceName = SourceName> {
  /** The account's configuration as it was stored or sent: it is checked here, its options against the source's own schema. */
  config: unknown
  /** Opens the folder a source's options name, as the platform's `files` does. */
  files(root: string): Files
  http: Http
  sockets: WebSockets
  clock: Clock
  logger: Logger
  /** One of the account's secrets, by its slot. Rejects with SecretNotHeldError while the core holds none. */
  secret(slot: SourceSecretSlot<S>): Promise<string>
  /** Where the source's requests go in place of its own address; its own address when omitted. */
  baseUrl?: string
}

/** The options a connector's builder is handed: the account's configuration has been checked. */
export type BuildOptions<S extends SourceName = SourceName> = Omit<ConnectorOptions<S>, "config"> & { config: AccountConfig }

/** What is declared beside a source's connector. */
export interface ConnectorEntry<S extends SourceName = SourceName> {
  /** Every host of the source's own address. They are on the allow-list only while an account of the source holds a credential. */
  hosts: readonly string[]
  /** How the source's responses tell of its rate limit; null for a source that makes no request. */
  rateProfile: RateProfile | null
  /** The schema of the `options` in an account's configuration. */
  optionsSchema: z.ZodType
  /** Builds the connector. `options.config.options` has passed `optionsSchema`. */
  build(options: BuildOptions<S>): Connector
}

/** An entry for every source the protocol names: the compiler refuses a source without one, and one without a source. */
export type ConnectorRegistry = { readonly [S in SourceName]: ConnectorEntry<S> }

/** Every source a connector exists for, with what is declared beside it. */
export const CONNECTORS: ConnectorRegistry = {
  fixture: {
    hosts: [],
    rateProfile: null,
    optionsSchema: fixtureOptionsSchema,
    build({ files, config }) {
      const { path, batchSize } = fixtureOptionsSchema.parse(config.options)
      return createFixtureConnector({ files: files(path), batchSize, containers: config.containers })
    }
  }
}

/** Builds a source's connector, or throws RpcError: `not_found` for a source that has none, `invalid_params` for a bad config. */
export function createConnector(registry: ConnectorRegistry, source: string, options: ConnectorOptions): Connector {
  if (!isSourceName(source)) {
    // The name may be a client's own text, so the message lists the sources there are instead of repeating it.
    throw new RpcError("not_found", `no connector exists for that source; the sources are: ${Object.keys(registry).join(", ")}`)
  }
  const entry: ConnectorEntry = registry[source]
  const parsed = accountConfigSchema.extend({ options: entry.optionsSchema }).safeParse(options.config)
  if (!parsed.success) throw new RpcError("invalid_params", `the ${source} connector's config is invalid: ${describeIssues(parsed.error)}`)
  return entry.build({ ...options, config: parsed.data })
}
