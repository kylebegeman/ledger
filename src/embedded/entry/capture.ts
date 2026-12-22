/**
 * `@kylebegeman/ledger/capture`: record what happens in a project and turn it
 * into receipts, without calling a model.
 */
export { annotateReceipt, consolidateSession, type ConsolidateOptions } from "../consolidate.js";
export { checkpointCapture, pushedHead, readCommits, resumeCapture, settleCheckout } from "../gitHistory.js";
export type { CaptureTarget, ReadCommitsOptions, ResumeResult, SettleResult } from "../gitHistory.js";
export { classifyCommand, classifyPath, filterFiles } from "../policy.js";
export type { LedgerCapturePolicy, LedgerCommandClass, LedgerPathClass } from "../policy.js";
export { areaOf, areasOf, LedgerRecorder, symbolsFromPatch } from "../recorder.js";
export type { CommandInput, CommitInput, EditInput, LedgerRecorderOptions } from "../recorder.js";
export { redactSecrets, redactSecretsDetailed, type RedactionResult } from "../redact.js";
