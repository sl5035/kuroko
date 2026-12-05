/**
 * What the evaluation takes of the core's own parts, under the package's name: the store a benchmark fills, the embedding work
 * it runs, the searches it times, and how far a search looks. It only hands them on, and nothing inside the core imports it.
 */
export { searchKeyword, STOP_WORD_COUNT } from "./index/keyword"
export { createRetriever, LEG_DEPTH, searchDepths } from "./index/retrieval"
export { searchVectors } from "./index/vectors"
export { embedBatch, queueAllUnembedded, vectorIndexInUse } from "./ingest/embed"
export type { LlmEvent, ModelRunner } from "./models/types"
export { KurokoError } from "./platform/errors"
export type { Logger } from "./platform/logger"
export { homePaths, prepareHome } from "./platform/paths"
export { seededRandom, type Random } from "./platform/random"
export { fullTable, insertAccount, openStore, vectorBytes, writeChunk, type ChunkRow, type Db, type VectorIndex } from "./store/index"
