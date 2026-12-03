import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import type { AppConfig } from "../common/types.js";
import { reviewedFacts, searchEvidence, type EvidenceHit, type ReviewedFact } from "../importer/evidence.js";

const STATE_READ_TIMEOUT_MS = 500;

type RetrievalState = { revision: number; cleanupPending: boolean; allowPassage?: (hit: EvidenceHit, canonicalHash: string) => boolean };

function readRetrievalState(file: string, previousRevision?: number, verifyPassages = false): RetrievalState | undefined {
  try {
    const db = new DatabaseSync(file, { readOnly: true, timeout: STATE_READ_TIMEOUT_MS });
    try {
      db.exec("BEGIN");
      // Reviewed jobs stay in the journal and never go back to an earlier phase.
      const { revision } = db.prepare(`SELECT COUNT(*) + COUNT(*) FILTER (WHERE phase <> 'planned')
        + COUNT(*) FILTER (WHERE phase = 'state_finalized') AS revision FROM cleanup_jobs`).get() as { revision: number };
      const pending = db.prepare(`SELECT DISTINCT s.document_id FROM generations g
        LEFT JOIN sessions s USING (source, native_session_id) WHERE g.state='cleanup_pending'`).all();
      const state = { revision, cleanupPending: pending.length > 0 };
      if (!verifyPassages && !state.cleanupPending && (previousRevision === undefined || previousRevision === revision)) return state;
      if (pending.some((row) => row.document_id == null)) return { ...state, allowPassage: () => false };
      const affected = new Set(pending.map((row) => row.document_id));
      const sessions = db.prepare(`SELECT document_id, source, native_session_id, canonical_hash FROM sessions
        WHERE classification='primary' AND status IN ('discovered','imported','source_missing')`).all();
      const safe = new Map(sessions.filter((row) => !affected.has(row.document_id)).map((row) => [row.document_id, row]));
      return { ...state, allowPassage(hit, hash) {
        const session = safe.get(hit.documentId);
        return session?.source === hit.source && session.native_session_id === hit.sessionId && session.canonical_hash === hash;
      } };
    } finally { db.close(); }
  } catch { return undefined; }
}

export interface LocalEvidence {
  hits: EvidenceHit[];
  facts: ReviewedFact[];
  warnings: string[];
  restricted: boolean;
}

const { config, query } = workerData as { config: AppConfig; query: string };
const port = parentPort!;
let state = readRetrievalState(config.stateDatabase);
if (state && !state.allowPassage) {
  const resume = once(port, "message");
  port.postMessage("recall");
  await resume;
  state = readRetrievalState(config.stateDatabase, state.revision);
}
if (!state) port.postMessage(null);
else {
  const warnings: string[] = [];
  if (state.allowPassage) {
    const reason = state.cleanupPending ? "Session cleanup is pending." : "Session cleanup changed during recall.";
    warnings.push(`${reason} Only state-verified local transcript excerpts are shown.`);
  }
  let hits: EvidenceHit[] = [];
  let facts: ReviewedFact[] = [];
  const hashes = new Map<string, string>();
  const allow = state.allowPassage;
  try {
    const evidence = searchEvidence(config, query, allow && ((hit, hash) => {
      if (!allow(hit, hash)) return false;
      hashes.set(hit.documentId, hash);
      return true;
    }));
    hits = evidence.hits;
    if (!evidence.available) warnings.push("The local original-evidence index is not available.");
  } catch { warnings.push("The local original-evidence index could not be read."); }
  if (!state.allowPassage) {
    try { facts = reviewedFacts(config, query); }
    catch { warnings.push("Reviewed current facts could not be read; check current-facts.json."); }
  }
  // Cleanup can change while FTS or the reviewed facts file is being read.
  const final = readRetrievalState(config.stateDatabase, state.revision, !!allow);
  if (!final) port.postMessage(null);
  else if (final.revision !== state.revision || final.cleanupPending !== state.cleanupPending ||
      (allow && !hits.every(hit => final.allowPassage?.(hit, hashes.get(hit.documentId)!)))) {
    port.postMessage({ hits: [], facts: [], restricted: true, warnings: ["Session cleanup changed during the local search. Retry the search."] } satisfies LocalEvidence);
  } else port.postMessage({ hits, facts, warnings, restricted: !!allow } satisfies LocalEvidence);
}
