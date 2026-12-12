import fs from "node:fs/promises";
import path from "node:path";
import { inSpan, telemetryCount } from "../common/telemetry.js";
import { MS_PER_SECOND } from "../common/limits.js";

import type { AppConfig, Source, SourceFingerprint, SessionReference, InventorySessionResult, CanonicalSession } from "../common/types.js";
import { ADAPTER_VERSION, CANONICAL_SCHEMA, CLASSIFICATION_POLICY_VERSION, REDACTION_POLICY_VERSION, RETAIN_POLICY_VERSION, SOURCES } from "../common/types.js";
import { documentIdFor, sha256 } from "../common/hashing.js";
import { createAdapters } from "../adapters/index.js";
import type { SessionAdapter } from "../adapters/adapter.js";
import { queueGeneration } from "./queue.js";
import type { StateDatabase } from "./state-db.js";
import { errorMessage } from "../common/logging.js";
import { redactText } from "../canonical/redact.js";
import { configuredExclusion, normalizeSessionLabel } from "./exclusions.js";
import { indexedDocuments, indexEvidence, removeEvidence } from "./evidence.js";

const SOURCE_READ_ATTEMPTS = 2;
// Redaction changes apply to new normalization, not to the identity of a source snapshot.
const SCAN_REDACTION_BASELINE = "3";

export interface ReviewedSession { origin: string; locator: string; canonicalHash: string; canonicalBytes: number; }

export interface ScanOptions {
  inventoryOnly?: boolean;
  indexOnly?: boolean;
  force?: boolean;
  source?: Source;
  offset?: number;
  limit?: number;
  sessionIds?: string[];
  review?: { expected: ReadonlyMap<string, ReviewedSession>; error: string; capture?: (session: CanonicalSession) => void };
  signal?: AbortSignal;
}

export interface ScanSummary {
  discovered: number;
  referencesConsumed: number;
  queued: number;
  unchanged: number;
  active: number;
  empty: number;
  errors: number;
  sourceMissing: number;
  excluded: number;
  configured: number;
  ambiguous: number;
  results: InventorySessionResult[];
}

function processingSignature(config: AppConfig): string {
  const exclusions = [...config.sessionExclusions.exactLabels].map(normalizeSessionLabel).sort();
  return `${CANONICAL_SCHEMA}|${ADAPTER_VERSION}|${SCAN_REDACTION_BASELINE}|classification:${CLASSIFICATION_POLICY_VERSION}|retain:${RETAIN_POLICY_VERSION}|exclusions:${JSON.stringify(exclusions)}`;
}

export interface Discovered { adapter: SessionAdapter; reference: SessionReference; }
function fingerprintSignature(value: unknown): string { return JSON.stringify(value); }
function evidenceSnapshot(origin: string, fingerprint: SourceFingerprint, canonicalHash: string): string {
  return sha256(JSON.stringify([origin, fingerprint, canonicalHash, REDACTION_POLICY_VERSION]));
}
async function exists(value: string): Promise<boolean> { try { await fs.access(value); return true; } catch { return false; } }
export function sourceRoot(adapter: SessionAdapter, config: AppConfig): string {
  if (adapter.discoveryRoot) return adapter.discoveryRoot;
  return adapter.source === "opencode" ? config.opencodeDatabase : config.sourceRoots[adapter.source];
}
function discoveryErrorLocator(adapter: SessionAdapter, config: AppConfig): string {
  return adapter.origin && adapter.origin !== config.localOrigin ? `<discovery:${adapter.origin}>` : "<discovery>";
}
export function ownsLocator(adapter: SessionAdapter, config: AppConfig, locator: string): boolean {
  const root = adapter.locatorRoot ?? sourceRoot(adapter, config);
  if (adapter.source === "opencode") return locator.startsWith(`${root}#`);
  return locator.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`);
}
function artifactErrorStatus(message: string): InventorySessionResult["status"] {
  return /configured limit|exceeds .* bytes/i.test(message) ? "too_large" : /JSON|malformed|Unexpected token/i.test(message) ? "malformed" : "error";
}
function withProcessingSignature(fingerprint: SourceFingerprint, signature: string): SourceFingerprint { return { ...fingerprint, processing_signature: signature }; }
function timestampOf(reference: SessionReference): number { const value = reference.sessionStartedAt ? Date.parse(reference.sessionStartedAt) : Number.NaN; return Number.isNaN(value) ? Number.POSITIVE_INFINITY : value; }

export function isFallbackId(id: string): boolean { return /^fallback-[a-f0-9]{32}$/.test(id); }

export function effectiveReference(state: StateDatabase, reference: SessionReference): SessionReference {
  const { source, nativeSessionId, locator } = reference;
  if (reference.identityIsFallback || source === "opencode") return reference;
  let alias = state.findSessionByAlias(source, `native:${nativeSessionId}`);
  if (!alias) {
    // A reused path alone is never authority to rename a native session.
    alias = state.findSessionByAlias(source, locator);
    if (!alias || !isFallbackId(alias) || alias === nativeSessionId || state.boundNativeId(source, alias) || state.getSession(source, nativeSessionId)) return reference;
    const prior = state.getSession(source, alias);
    if (!prior || prior.sourceLocator !== locator || prior.sessionStartedAt !== reference.sessionStartedAt && prior.status !== "empty_after_normalization") return reference;
  }
  return { ...reference, nativeSessionId: alias, metadata: { ...reference.metadata, native_session_id: alias }, identityIsFallback: false };
}

// File adapters honor the caller's document identity, including a provisional
// fallback. Verify the physical header independently of that override.
export async function sourceMatches(adapter: SessionAdapter, reference: SessionReference, expectedId: string | undefined): Promise<boolean> {
  return await adapter.readNativeId(reference) === expectedId;
}

export function selectSourceOwners(config: AppConfig, discovered: Discovered[], onlySource?: Source): Discovered[] {
  for (const source of SOURCES) {
    if (onlySource && onlySource !== source) continue;
    for (const nativeId of config.promotedSessions[source]) {
      if (!discovered.some(({ adapter, reference }) => adapter.source === source && (adapter.origin ?? config.localOrigin) === config.localOrigin && reference.nativeSessionId === nativeId)) {
        throw new Error(`Promoted ${source} session ${nativeId} is absent from ${config.localOrigin}; no importer state was changed`);
      }
    }
  }
  const selected = discovered.filter(({ adapter, reference }) => adapter.origin !== "desktop" || !config.promotedSessions[adapter.source].includes(reference.nativeSessionId));
  const owners = new Map<string, { origin: string; locator: string }>();
  for (const { adapter, reference } of selected) {
    const key = `${adapter.source}\n${reference.nativeSessionId}`;
    const origin = adapter.origin ?? config.localOrigin;
    const earlier = owners.get(key);
    if (earlier && earlier.origin !== origin) throw new Error(`Duplicate ${adapter.source} session ${reference.nativeSessionId} at ${earlier.locator} and ${reference.locator}; no importer state was changed`);
    owners.set(key, { origin, locator: reference.locator });
  }
  return selected;
}

export async function scan(config: AppConfig, state: StateDatabase, options: ScanOptions = {}): Promise<ScanSummary> {
  return inSpan("hindsight.scan", { "hindsight.scan.forced": options.force === true, "hindsight.scan.index_only": options.indexOnly === true }, async (span) => {
    const result = await scanSources(config, state, options);
    span?.setAttributes({ "hindsight.scan.discovered": result.discovered, "hindsight.scan.queued": result.queued, "hindsight.scan.errors": result.errors });
    for (const outcome of ["discovered", "queued", "unchanged", "active", "empty", "errors", "sourceMissing", "excluded", "configured", "ambiguous"] as const) telemetryCount("hindsight.scan.sessions", result[outcome], { outcome });
    return result;
  }, undefined, (result) => result.errors > 0 ? "error" : "ok");
}

async function scanSources(config: AppConfig, state: StateDatabase, options: ScanOptions): Promise<ScanSummary> {
  let desktopUnavailable = false;
  const adapters = createAdapters(config, undefined, () => { desktopUnavailable = true; }).filter((adapter) => !options.source || adapter.source === options.source);
  const signature = processingSignature(config);
  const indexed = options.inventoryOnly ? new Map<string, never>() : indexedDocuments(config);
  const summary: ScanSummary = { discovered: 0, referencesConsumed: 0, queued: 0, unchanged: 0, active: 0, empty: 0, errors: 0, sourceMissing: 0, excluded: 0, configured: 0, ambiguous: 0, results: [] };
  let discovered: Discovered[] = [];
  const unhealthy = new Set<SessionAdapter>();
  const enumerated = new Set<SessionAdapter>();
  const seen = new Map<SessionAdapter, Set<string>>();
  const discoveryErrors: Array<{ adapter: SessionAdapter; locator: string; message: string }> = [];
  function reportArtifactError(adapter: SessionAdapter, locator: string, nativeSessionId: string, error: unknown): void {
    options.signal?.throwIfAborted();
    unhealthy.add(adapter);
    summary.errors += 1;
    if (options.review) throw new Error(options.review.error, { cause: error });
    const message = redactText(errorMessage(error)).text;
    if (!options.inventoryOnly) state.recordScanError(adapter.source, locator, message);
    summary.results.push({ source: adapter.source, nativeSessionId, locator, status: artifactErrorStatus(message), error: message });
  }
  for (const adapter of adapters) {
    options.signal?.throwIfAborted();
    const origin = adapter.origin ?? config.localOrigin;
    try {
      const known = state.listSessions(adapter.source).some((session) => session.sourceOrigin === origin);
      if (!(await exists(sourceRoot(adapter, config)))) {
        if (known || origin !== config.localOrigin) throw new Error("Configured source is unavailable; existing evidence was retained");
        continue;
      }
      await inSpan("hindsight.source.discover", { source: adapter.source, origin }, async () => {
        for await (const reference of adapter.discover({ requireRoot: true, onArtifactError: (locator, error) => {
          unhealthy.add(adapter);
          discoveryErrors.push({ adapter, locator, message: redactText(errorMessage(error)).text });
        } })) {
          options.signal?.throwIfAborted();
          discovered.push({ adapter, reference });
        }
      });
      enumerated.add(adapter);
    } catch (error) {
      options.signal?.throwIfAborted();
      unhealthy.add(adapter);
      discoveryErrors.push({ adapter, locator: discoveryErrorLocator(adapter, config), message: redactText(errorMessage(error)).text });
    }
  }
  options.signal?.throwIfAborted();
  try { discovered = selectSourceOwners(config, discovered, options.source); }
  catch (error) { if (options.review) throw new Error(options.review.error, { cause: error }); throw error; }
  for (const adapter of options.inventoryOnly ? [] : adapters) {
    if (adapter.origin && adapter.origin !== config.localOrigin) continue;
    state.upsertSource(adapter.source, sourceRoot(adapter, config));
    state.markScanStarted(adapter.source, new Date().toISOString());
  }
  if (desktopUnavailable) {
    for (const { source } of adapters) {
      summary.errors += 1;
      if (!options.inventoryOnly) state.recordScanError(source, "<discovery:desktop>", "The desktop feed is unavailable; existing evidence was retained");
    }
  }
  for (const { adapter, locator, message } of discoveryErrors) {
    if (!options.inventoryOnly) state.recordScanError(adapter.source, locator, message);
    summary.errors += 1;
    if (locator !== discoveryErrorLocator(adapter, config)) {
      summary.discovered += 1;
      summary.results.push({ source: adapter.source, nativeSessionId: "<discovery>", locator, status: artifactErrorStatus(message), error: message });
    }
  }
  if (!options.inventoryOnly) for (const adapter of enumerated) state.clearScanError(adapter.source, discoveryErrorLocator(adapter, config));
  discovered.sort((a, b) => timestampOf(a.reference) - timestampOf(b.reference) || a.adapter.source.localeCompare(b.adapter.source) || a.reference.nativeSessionId.localeCompare(b.reference.nativeSessionId));
  const offset = options.offset ?? 0;
  const matching = options.sessionIds ? discovered.filter(({ reference }) => options.sessionIds!.includes(effectiveReference(state, reference).nativeSessionId)) : discovered;
  const selected = options.limit === undefined ? matching.slice(offset) : matching.slice(offset, offset + options.limit);
  summary.referencesConsumed = selected.length;
  summary.discovered += selected.length;
  const review = options.review;
  if (review) {
    const ids = new Set<string>();
    if (summary.errors || selected.length !== review.expected.size) throw new Error(review.error);
    for (const { adapter, reference } of selected) {
      const identity = effectiveReference(state, reference).nativeSessionId;
      const expected = review.expected.get(identity);
      if (!expected || ids.has(identity) || expected.origin !== (adapter.origin ?? config.localOrigin) || expected.locator !== reference.locator) throw new Error(review.error);
      ids.add(identity);
    }
  }
  for (const item of selected) {
    options.signal?.throwIfAborted();
    const { adapter, reference: discoveredReference } = item;
    const origin = adapter.origin ?? config.localOrigin;
    const effective = effectiveReference(state, discoveredReference);
    const frozen = state.getSession(adapter.source, effective.nativeSessionId);
    if (desktopUnavailable && frozen?.sourceOrigin === "desktop" && !config.promotedSessions[adapter.source].includes(discoveredReference.nativeSessionId)) continue;
    const observed = seen.get(adapter) ?? new Set<string>();
    if (discoveredReference.identityIsFallback && state.boundNativeId(adapter.source, effective.nativeSessionId)) {
      reportArtifactError(adapter, effective.locator, effective.nativeSessionId, new Error("Previously identified session has no native header; existing evidence was retained"));
      continue;
    }
    if (!options.inventoryOnly && effective !== discoveredReference && !state.boundNativeId(adapter.source, effective.nativeSessionId)) {
      state.bindNativeId(adapter.source, effective.nativeSessionId, discoveredReference.nativeSessionId);
    }
    observed.add(effective.nativeSessionId);
    seen.set(adapter, observed);
    let structuralClassification;
    try { structuralClassification = discoveredReference.classification ?? await adapter.classify(discoveredReference); }
    catch (error) { reportArtifactError(adapter, discoveredReference.locator, discoveredReference.nativeSessionId, error); continue; }
    const label = discoveredReference.sessionLabel ?? discoveredReference.metadata.title ?? structuralClassification.label;
    const documentId = documentIdFor(adapter.source, effective.nativeSessionId);
    const configured = configuredExclusion(label, config.sessionExclusions);
    let tombstone = state.getExclusionTombstone(adapter.source, effective.nativeSessionId, documentId);
    if (!tombstone && effective !== discoveredReference) {
      // Older transitions recorded the fallback ID alongside the native document ID.
      const originalDocument = documentIdFor(adapter.source, discoveredReference.nativeSessionId);
      tombstone = state.getExclusionTombstone(adapter.source, effective.nativeSessionId, originalDocument)
        ?? state.getExclusionTombstone(adapter.source, discoveredReference.nativeSessionId, originalDocument);
    }
    const classification = configured ?? (tombstone ? { kind: "configured-exclusion" as const, reason: `persisted-configured-exclusion:${tombstone.label}`, policyVersion: structuralClassification.policyVersion } : structuralClassification);
    const reference = { ...effective, classification, ...(label ? { sessionLabel: label } : {}) };
    if (review && (classification.kind !== "primary" || frozen?.status === "ambiguous_preserved")) throw new Error(review.error);
    if (!options.inventoryOnly && configured && label) {
      state.recordExclusionTombstone({ source: adapter.source, nativeSessionId: reference.nativeSessionId, documentId, locator: discoveredReference.locator, label, normalizedLabel: label.normalize("NFKC").trim().toLowerCase(), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
    }
    if (!options.inventoryOnly) state.recordArtifact({
      source: adapter.source,
      locator: discoveredReference.locator,
      nativeSessionId: reference.nativeSessionId,
      documentId: documentIdFor(adapter.source, reference.nativeSessionId),
      classification,
      observedAt: new Date().toISOString(),
      sessionStartedAt: reference.sessionStartedAt,
      sessionUpdatedAt: reference.sessionUpdatedAt,
    });
    if (frozen?.status === "ambiguous_preserved" && classification.kind !== "configured-exclusion") {
      if (!options.inventoryOnly) {
        state.clearScanCandidate(adapter.source, reference.nativeSessionId);
        state.clearScanError(adapter.source, reference.locator);
        if (indexed.delete(frozen.documentId)) removeEvidence(config, frozen.documentId);
      }
      summary.ambiguous += 1;
      summary.results.push({ source: adapter.source, nativeSessionId: reference.nativeSessionId, locator: reference.locator, status: "ambiguous" });
      continue;
    }
    if (classification.kind !== "primary") {
      if (!options.inventoryOnly) state.clearScanError(adapter.source, reference.locator);
      if (classification.kind === "subagent") summary.excluded += 1;
      else if (classification.kind === "configured-exclusion") summary.configured += 1;
      else summary.ambiguous += 1;
      const existing = state.getSession(adapter.source, reference.nativeSessionId);
      const sameArtifact = existing?.sourceLocator === reference.locator;
      const safeToMutateSession = existing && (adapter.source !== "claude" || sameArtifact);
      if (!options.inventoryOnly) state.clearScanCandidate(adapter.source, reference.nativeSessionId);
      if (!options.inventoryOnly && safeToMutateSession) {
        if (indexed.delete(existing.documentId)) removeEvidence(config, existing.documentId);
        const latest = state.getLatestGeneration(adapter.source, reference.nativeSessionId);
        const preserveAmbiguous = classification.kind === "ambiguous" && latest?.state === "completed";
        const excludedStatus = classification.kind === "subagent" ? "excluded_subagent" : classification.kind === "configured-exclusion" ? "excluded_configured" : preserveAmbiguous ? "ambiguous_preserved" : "excluded_ambiguous";
        state.setSessionClassification(adapter.source, reference.nativeSessionId, classification, excludedStatus);
        if (!preserveAmbiguous) state.markSessionGenerationsCleanupPending(adapter.source, reference.nativeSessionId, `${classification.kind}: classification changed or was discovered after import`);
      }
      summary.results.push({ source: adapter.source, nativeSessionId: reference.nativeSessionId, locator: reference.locator, status: classification.kind === "subagent" ? "excluded_subagent" : classification.kind === "configured-exclusion" ? "excluded_configured" : "ambiguous" });
      continue;
    }
    let fingerprint: SourceFingerprint;
    try { fingerprint = withProcessingSignature(await adapter.fingerprint(reference), signature); }
    catch (error) { reportArtifactError(adapter, reference.locator, reference.nativeSessionId, error); continue; }
    const previous = frozen;
    const tracked = previous?.canonicalHash ? state.getGeneration(adapter.source, reference.nativeSessionId, previous.canonicalHash) : undefined;
    const acknowledged = previous?.canonicalHash && previous.acknowledgedHash === previous.canonicalHash && previous.acknowledgedPolicy === RETAIN_POLICY_VERSION;
    const knownEmpty = previous?.status === "empty_after_normalization";
    const sameFingerprint = previous && fingerprintSignature(previous.sourceFingerprint) === fingerprintSignature(fingerprint);
    const entry = previous && indexed.get(previous.documentId);
    const exactIndex = entry?.canonicalHash === previous?.canonicalHash;
    const rebuiltIndex = acknowledged && !exactIndex && entry?.sourceSnapshot && entry.sourceSnapshot === evidenceSnapshot(origin, fingerprint, entry.canonicalHash);
    const unchanged = previous && !options.inventoryOnly && !review && !options.force && sameFingerprint && previous.canonicalHash && (knownEmpty || acknowledged && (exactIndex || rebuiltIndex) || exactIndex && tracked && ["queued", "submitted", "processing", "failed"].includes(tracked.state));
    if (unchanged) {
      state.clearScanError(adapter.source, reference.locator);
      state.clearScanCandidate(adapter.source, reference.nativeSessionId);
      summary.unchanged += 1;
      if (knownEmpty) summary.empty += 1;
      const latest = state.getLatestGeneration(adapter.source, reference.nativeSessionId);
      const restoredStatus = previous.status === "source_missing" ? latest?.state === "completed" ? "imported" : "discovered" : previous.status;
      state.markSessionSeen(adapter.source, reference.nativeSessionId, fingerprint, fingerprint.size, fingerprint.mtimeMs, restoredStatus, reference.locator, adapter.origin ?? config.localOrigin);
      summary.results.push({ source: adapter.source, nativeSessionId: reference.nativeSessionId, locator: reference.locator, status: knownEmpty ? "empty_after_normalization" : "eligible", canonicalBytes: previous.canonicalBytes, canonicalTurns: previous.canonicalTurns, startedAt: previous.sessionStartedAt, updatedAt: previous.sessionUpdatedAt });
      continue;
    }
    const settled = options.inventoryOnly || review || options.force || sameFingerprint && acknowledged || config.sessionSettleSeconds === 0 || state.observeScanCandidate(
      adapter.source,
      reference.nativeSessionId,
      fingerprintSignature(fingerprint),
      new Date().toISOString(),
      config.sessionSettleSeconds * MS_PER_SECOND,
      origin,
    );
    if (!settled) {
      summary.active += 1;
      summary.results.push({ source: adapter.source, nativeSessionId: reference.nativeSessionId, locator: reference.locator, status: "active", startedAt: reference.sessionStartedAt, updatedAt: reference.sessionUpdatedAt });
      continue;
    }
    if (!options.inventoryOnly) state.clearScanCandidate(adapter.source, reference.nativeSessionId);

    let session: CanonicalSession | undefined;
    let loaded = false;
    try {
      for (let attempt = 0; attempt < SOURCE_READ_ATTEMPTS && !loaded; attempt += 1) {
        session = await inSpan("hindsight.source.normalize", { source: adapter.source, origin: adapter.origin ?? config.localOrigin }, () => adapter.load(reference, { spoolDirectory: config.spoolDirectory, maxCanonicalBytes: config.maxCanonicalBytes, signal: options.signal }));
        if (options.signal?.aborted) {
          await session.cleanup();
          options.signal.throwIfAborted();
        }
        const after = withProcessingSignature(await adapter.fingerprint(reference), signature);
        if (fingerprintSignature(fingerprint) !== fingerprintSignature(after)) {
          await session.cleanup();
          if (attempt === 1) throw new Error("Source changed while it was being normalized; retry on the next scan");
          fingerprint = after;
          continue;
        }
        if (!await sourceMatches(adapter, reference, discoveredReference.identityIsFallback ? undefined : discoveredReference.nativeSessionId)) throw new Error("Source identity changed during normalization; retry on the next scan");
        fingerprint = after;
        loaded = true;
      }
    } catch (error) {
      await session?.cleanup().catch(() => undefined);
      reportArtifactError(adapter, reference.locator, reference.nativeSessionId, error);
      continue;
    }
    if (!session) continue;
    let captured = false;
    try {
      const tooLarge = session.canonicalBytes > config.maxCanonicalBytes;
      const expected = review?.expected.get(reference.nativeSessionId);
      if (review && (!expected || tooLarge || session.emptyAfterNormalization || session.source !== adapter.source || session.nativeSessionId !== reference.nativeSessionId || session.documentId !== documentIdFor(adapter.source, reference.nativeSessionId) || session.sourceLocator !== reference.locator || session.canonicalHash !== expected.canonicalHash || session.canonicalBytes !== expected.canonicalBytes || session.classification && session.classification.kind !== "primary")) throw new Error(review.error);
      summary.results.push({ source: adapter.source, nativeSessionId: session.nativeSessionId, locator: reference.locator, origin, canonicalHash: session.canonicalHash, status: tooLarge ? "too_large" : session.emptyAfterNormalization ? "empty_after_normalization" : "eligible", canonicalBytes: session.canonicalBytes, canonicalTurns: session.canonicalTurns, redactionCount: session.redactionCount, startedAt: session.sessionStartedAt, updatedAt: session.sessionUpdatedAt });
      if (tooLarge) { unhealthy.add(adapter); summary.errors += 1; if (!options.inventoryOnly) state.recordScanError(adapter.source, reference.locator, "Canonical document is too large"); continue; }
      if (!options.inventoryOnly) {
        const sourceSnapshot = evidenceSnapshot(origin, fingerprint, session.canonicalHash);
        try { await inSpan("hindsight.evidence.index", { source: session.source, "hindsight.canonical.bytes": session.canonicalBytes }, () => indexEvidence(config, session, sourceSnapshot, options.indexOnly && options.force)); }
        catch (error) {
          unhealthy.add(adapter); summary.errors += 1;
          const message = `Evidence index failed: ${redactText(errorMessage(error)).text}`;
          state.recordScanError(adapter.source, reference.locator, message);
          summary.results[summary.results.length - 1] = { source: adapter.source, nativeSessionId: reference.nativeSessionId, locator: reference.locator, status: "error", error: message };
          continue;
        }
      }
      if (options.inventoryOnly && review?.capture) { review.capture(session); captured = true; }
      if (!options.inventoryOnly) state.clearScanError(adapter.source, reference.locator);
      if (session.emptyAfterNormalization) summary.empty += 1;
      if (!options.inventoryOnly && previous && acknowledged && fingerprintSignature(previous.sourceFingerprint) === fingerprintSignature(fingerprint)) {
        state.markSessionSeen(adapter.source, reference.nativeSessionId, fingerprint, fingerprint.size, fingerprint.mtimeMs, previous.status === "source_missing" ? "imported" : previous.status, reference.locator, adapter.origin ?? config.localOrigin);
      } else if (!options.inventoryOnly) {
        state.upsertSession({ source: session.source, sourceOrigin: adapter.origin ?? config.localOrigin, nativeSessionId: session.nativeSessionId, documentId: session.documentId, sourceLocator: session.sourceLocator, sourceSize: fingerprint.size, sourceMtime: fingerprint.mtimeMs, sourceFingerprint: fingerprint, canonicalHash: session.canonicalHash, canonicalBytes: session.canonicalBytes, canonicalTurns: session.canonicalTurns, canonicalSchema: CANONICAL_SCHEMA, sessionStartedAt: session.sessionStartedAt, sessionUpdatedAt: session.sessionUpdatedAt, status: session.emptyAfterNormalization ? "empty_after_normalization" : "discovered", lastSeenAt: new Date().toISOString(), classification: session.classification ?? classification });
        state.addAlias(session.source, reference.locator, session.nativeSessionId);
        const generation = options.indexOnly ? undefined : queueGeneration(state, session, config.hindsight.bankId);
        if (generation) summary.queued += 1;
        else if (!session.emptyAfterNormalization && state.getSession(session.source, session.nativeSessionId)?.acknowledgedHash === session.canonicalHash) state.setSessionStatus(session.source, session.nativeSessionId, "imported");
      }
    } finally { if (!captured) await session.cleanup().catch(() => undefined); }
  }

  const unrestricted = options.limit === undefined && options.offset === undefined && !options.sessionIds;
  if (!options.inventoryOnly && unrestricted) {
    for (const adapter of enumerated) {
      options.signal?.throwIfAborted();
      if (unhealthy.has(adapter)) continue;
      const root = sourceRoot(adapter, config);
      const stableRoot = adapter.locatorRoot ?? root;
      const unchangedRoot = stableRoot === root ? await exists(root) : await fs.realpath(stableRoot).then((current) => current === root, () => false);
      options.signal?.throwIfAborted();
      if (!unchangedRoot) {
        unhealthy.add(adapter);
        state.recordScanError(adapter.source, discoveryErrorLocator(adapter, config), "Source became unavailable or changed generation during the scan; existing evidence was retained");
        summary.errors += 1;
        continue;
      }
      const origin = adapter.origin ?? config.localOrigin;
      const owns = (locator: string) => ownsLocator(adapter, config, locator)
        && !adapters.some((other) => other !== adapter && other.source === adapter.source && ownsLocator(other, config, locator));
      const references = discovered.filter((item) => item.adapter === adapter).map((item) => item.reference);
      const observed = seen.get(adapter) ?? new Set<string>();
      const locators = new Set(references.map((reference) => reference.locator));
      state.clearMissingScanErrors(adapter.source, locators, owns);
      state.clearMissingScanCandidates(adapter.source, origin, observed, locators, owns);
      for (const old of state.listSessions(adapter.source)) {
        if (old.sourceOrigin === origin && !observed.has(old.nativeSessionId) && !["source_missing", "excluded_subagent", "excluded_ambiguous", "excluded_configured", "ambiguous_preserved", "cleanup_pending"].includes(old.status)) { state.markSourceMissing(old.source, old.nativeSessionId, new Date().toISOString()); summary.sourceMissing += 1; }
      }
    }
  }
  if (!options.inventoryOnly && unrestricted && !desktopUnavailable) {
    for (const source of new Set(adapters.map((adapter) => adapter.source))) {
      if (![...unhealthy].some((adapter) => adapter.source === source)) state.markScanCompleted(source, new Date().toISOString());
    }
  }
  return summary;
}
