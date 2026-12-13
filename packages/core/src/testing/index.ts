// What a scripted model provider throws to fail as the provider itself would: the core tells a provider's failure by it.
export { ProviderError } from "../models/types"
export {
  connectorSuite,
  type ConnectorSubject,
  type RecordedFailure,
  type RecordedObject,
  type RecordedSource,
  type RecordedVersion,
  type RegisterTest,
  type StagedReplies
} from "./connectorSuite"
export { startTestCore, type TestCore, type TestCoreOptions } from "./core"
export { createExampleConnector, EXAMPLE_ENTRY, EXAMPLE_HOSTS, type ExampleConnectorOptions } from "./exampleConnector"
export { FakeClock } from "./fakeClock"
export { fakeLoopDelay, type FakeLoopDelay } from "./fakeLoopDelay"
export { HashEmbedder, hashEmbedding } from "./hashEmbedder"
export { InlineWorkers } from "./inlineWorkers"
export { answerLinear, type LinearMoment, type LinearStandInReply } from "./linearStandIn"
export { LINEAR_WORKSPACE } from "./linearWorkspace"
export { MadeUpFiles, type MadeUpEntry } from "./madeUpFiles"
export { MemoryLogger, type LogRecord } from "./memoryLogger"
export { MemoryTimeMachine } from "./memoryTimeMachine"
export {
  RecordedHttp,
  UnrecordedRequestError,
  type RecordedExchange,
  type RecordedResponse,
  type SeenRequest,
  type StandIn,
  type UnreachableExchange
} from "./recordedHttp"
export { recordedNotes } from "./recordedNotes"
export { referenceRanking, type ReferenceChunk } from "./referenceRanking"
export {
  loadRecordedSource,
  recordedSourceFileSchema,
  recordedSourcePath,
  type LoadedRecordedSource,
  type RecordedSourceFile
} from "./recordedSource"
export { RECORDER_COMMANDS, RECORDER_USAGE, runRecorder, type RecorderCommandSeams, type RecorderHost } from "./recorder/command"
export { scanRecordings } from "./recorder/scan"
export { shapeOf, shapeProblems, type RecordedShape } from "./recorder/shape"
export {
  confirming,
  isExtraction,
  isLineCheck,
  isNoteReading,
  isVerdict,
  ScriptedLlm,
  UnscriptedCallError,
  type EmbedStep,
  type ModelListStep,
  type ReplyStep,
  type ScriptedReply
} from "./scriptedLlm"
export { ScriptedFolderWatch } from "./scriptedFolderWatch"
export { ScriptedSocket, ScriptedSockets } from "./scriptedSockets"
export {
  ScriptedSource,
  ScriptedStream,
  type CallStep,
  type FetchAnswer,
  type ListStep,
  type ScriptedBatch,
  type ScriptedCall,
  type ScriptedCheck,
  type ScriptedFailure,
  type ScriptedPause,
  type ScriptedSourceOptions,
  type SyncStep
} from "./scriptedSource"
export { ScriptedStt, ScriptedSttStream, type ScriptedLine, type ScriptedSttOptions } from "./scriptedStt"
export { answerSlack } from "./slackStandIn"
export {
  SLACK_WORKSPACE,
  type SlackWorkspace,
  type SlackWorkspaceConversation,
  type SlackWorkspaceMessage,
  type SlackWorkspaceUser
} from "./slackWorkspace"
export { assertTemporaryHome, tempHome, type TempHome } from "./tempHome"
export { createTestPlatform, type TestPlatform, type TestPlatformOptions } from "./testPlatform"
