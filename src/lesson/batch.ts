import { hash, limits } from "../xml/tokenizer.js";
import { code, count, type Original } from "../observations/schema.js";
import { dedup, type Collection } from "../observations/archive.js";
import { assess } from "./review.js";
import { issue, verify, type Certificate } from "../custody/snapshot.js";
import { studyPacket } from "../custody/transcript.js";

/**
 * Batch sign-off for several classroom groups at once.
 *
 * Every requested session is adjudicated independently from the same archived
 * collection. A group whose review is definitive receives a sealed
 * `Certificate` (the formal receipt); every other group keeps a complete,
 * machine-readable list of exact gaps. Diagnostic *rows* are capped at 200,
 * but the true fault total and the true gap total are always counted in full.
 * The whole report is canonicalised and digested so the same raw input in any
 * sharding / retransmission arrangement replays to the same digest.
 */

export interface GapFinding {
  /** Stable machine code, e.g. `weather-unobserved` or `capture-audit-missing`. */
  code: string;
  /** Human readable explanation in the language of the operator. */
  message: string;
  /** Exact original witnesses (source id, ordinal, byte range, canonical hash). */
  refs: Original[];
  /** Business record this finding is about (session / capture / audit / ...). */
  subject?: string;
  /** Business time window or review minute, when the gap is interval shaped. */
  from?: number;
  to?: number;
  /** Secondary detail: dismissed audit reasons, observers, partner ids ... */
  reasons?: string[];
  observers?: string[];
  partners?: string[];
}

export interface PacketMeta {
  ready: boolean;
  bytes?: number;
  digest?: string;
  required?: number;
  reason?: string;
}

export interface BatchGroup {
  session: string;
  status: "ready" | "pending" | "unknown";
  classId?: string;
  receipt: Certificate | null;
  receiptDigest: string | null;
  /** Raw review problems, preserved for operators reading the report. */
  problems: string[];
  /** True number of atomic, traceable gap findings for this group. */
  gapCount: number;
  gaps: GapFinding[];
  /** Number of deduplicated original references the conclusion rests on. */
  evidenceCount: number;
  /** Station source ids that supplied the group's evidence. */
  sources: string[];
  packet?: PacketMeta;
}

export interface SourceDiagnostic {
  source: string;
  from: number;
  to: number;
  reason: string;
}

export interface BatchTotals {
  groups: number;
  signed: number;
  pending: number;
  unknown: number;
  /** Sum of every atomic gap finding across all groups (never capped). */
  gaps: number;
  /** True parser/ledger fault count across every station source. */
  diagnostics: number;
  sources: number;
}

export interface BatchReport {
  type: "teaching-batch/1";
  /** Requested session ids, sorted and de-duplicated (request order is irrelevant). */
  sessions: string[];
  at: number;
  diagnosticLimit: number;
  packetBytes?: number;
  totals: BatchTotals;
  groups: BatchGroup[];
  /** At most `diagnosticLimit` physical diagnostics, in source/range order. */
  diagnostics: SourceDiagnostic[];
  /** True diagnostics not represented by the listed rows. */
  omittedDiagnostics: number;
  digest: string;
}

export interface BatchOptions {
  diagnosticLimit?: number;
  packetBytes?: number;
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map(canonical).join(",") + "]";
  }
  const row = value as Record<string, unknown>;
  return "{" + Object.keys(row).sort().map(key => JSON.stringify(key) + ":" + canonical(row[key])).join(",") + "}";
}

function sortGaps(gaps: GapFinding[]): GapFinding[] {
  return gaps
    .map((gap, index) => ({ gap, index, key: canonical(gap) }))
    .sort((a, b) => (a.gap.code === b.gap.code
      ? a.key.localeCompare(b.key, "en") || a.index - b.index
      : a.gap.code.localeCompare(b.gap.code, "en")))
    .map(row => row.gap);
}

/** Witnesses of a record id whether it is an indexed value or a conflict variant. */
function ownWitnesses(collection: Collection, id: string): Original[] {
  const named = collection.values.get(id);
  if (named) {
    return dedup(named.witnesses);
  }
  const found: Original[] = [];
  for (const variants of collection.conflicts.values()) {
    const row = variants.find(item => item.record.id === id);
    if (row) {
      found.push(...row.witnesses);
    }
  }
  return dedup(found);
}

type Review = ReturnType<typeof assess>;

function collectGaps(collection: Collection, at: number, result: Review): GapFinding[] {
  const gaps: GapFinding[] = [];
  const add = (gap: GapFinding) => gaps.push(gap);

  if (result.status === "unknown") {
    add({
      code: "session-record-missing",
      message: "no unambiguous session record is archived for this group",
      refs: dedup(result.conflicts.flatMap(conflict => conflict.evidence)),
    });
    for (const conflict of result.conflicts) {
      add({ code: "competing-records", message: `conflicting variants for record ${conflict.id}`, subject: conflict.id, refs: conflict.evidence });
    }
    return sortGaps(gaps);
  }

  const sessionRow = collection.values.get(result.session);
  const session = sessionRow?.record.kind === "session" ? sessionRow.record : null;
  const captureRows = collection.captures.get(result.session) ?? [];
  const captureWitnesses = (id: string) => dedup(captureRows.find(row => row.record.id === id)?.witnesses ?? []);

  if (session && session.until > at) {
    add({
      code: "slot-not-ended",
      message: `teaching slot ends at minute ${session.until}; review cutoff is ${at}`,
      subject: session.id, from: at, to: session.until, refs: ownWitnesses(collection, session.id),
    });
  }

  const evaluation = result.evaluation;
  if (evaluation.state !== "approved") {
    add({
      code: `session-audit-${evaluation.state}`,
      message: `the session review decision is ${evaluation.state}`,
      subject: result.session, observers: evaluation.observers,
      reasons: evaluation.rejected.map(row => `${row.id}: ${row.reason}`), refs: evaluation.witnesses,
    });
    for (const rejected of evaluation.rejected) {
      add({ code: "audit-dismissed", message: `${rejected.id}: ${rejected.reason}`, subject: rejected.id, refs: ownWitnesses(collection, rejected.id) });
    }
  }

  const enrolled = result.enrolled;
  for (const id of enrolled.conflicted) {
    add({ code: "roster-competing", message: `competing reservation variants for ${id}`, subject: id, refs: ownWitnesses(collection, id) });
  }
  if (enrolled.enrolled === 0) {
    add({ code: "roster-empty", message: "no learner registration is accepted under the class and seat rules", subject: result.session, refs: enrolled.references });
  }
  for (const waiting of enrolled.waiting) {
    add({ code: "reservation-waiting", message: `${waiting.id}: ${waiting.reason}`, subject: waiting.id, refs: ownWitnesses(collection, waiting.id) });
  }

  for (const conflict of result.conflicts) {
    add({ code: "competing-records", message: `conflicting record variants for ${conflict.id}`, subject: conflict.id, refs: conflict.evidence });
  }

  for (const pair of result.overlaps) {
    add({
      code: "capture-overlap",
      message: `${pair.first} and ${pair.next} use the same instrument simultaneously at minute ${pair.at}`,
      subject: pair.first, partners: [pair.next], from: pair.at,
      refs: dedup([...captureWitnesses(pair.first), ...captureWitnesses(pair.next)]),
    });
  }

  for (const record of result.records) {
    const own = captureWitnesses(record.id);
    const raw = captureRows.find(row => row.record.id === record.id)?.record;
    if (raw && raw.kind === "capture" && raw.signal < 40) {
      add({ code: "capture-weak-signal", message: `signal score ${raw.signal} is below the independent threshold 40`, subject: record.id, from: record.from, to: record.to, refs: own });
    }
    if (at < record.to) {
      add({ code: "capture-after-cutoff", message: `capture ${record.id} ends at minute ${record.to}, after the review cutoff ${at}`, subject: record.id, from: record.from, to: record.to, refs: own });
    }
    for (const window of record.weather) {
      if (window.state !== "clear") {
        add({
          code: `weather-${window.state}`,
          message: `weather window ${window.from}-${window.to} is ${window.state}${window.clarity === null ? "" : ` (clarity ${window.clarity})`}`,
          subject: record.id, from: window.from, to: window.to,
          refs: dedup([...window.evidence, ...own]),
        });
      }
    }
    const judgment = record.audit;
    if (judgment.state !== "approved") {
      add({
        code: `capture-audit-${judgment.state}`,
        message: `the capture audit for ${record.id} is ${judgment.state}`,
        subject: record.id, observers: judgment.observers,
        reasons: judgment.rejected.map(row => `${row.id}: ${row.reason}`), refs: judgment.witnesses,
      });
      for (const rejected of judgment.rejected) {
        add({ code: "audit-dismissed", message: `${rejected.id}: ${rejected.reason}`, subject: rejected.id, refs: ownWitnesses(collection, rejected.id) });
      }
    }
  }

  if (result.records.length === 0) {
    add({ code: "capture-missing", message: `no completed, parseable capture is archived for session ${result.session}`, subject: result.session, refs: ownWitnesses(collection, result.session) });
  }

  return sortGaps(gaps);
}

export function batchSignOff(collection: Collection, requested: Iterable<string>, at: number, options: BatchOptions = {}): BatchReport {
  count(at, 0, 1_000_000, "review minute");
  const diagnosticLimit = options.diagnosticLimit ?? limits.diagnostics;
  count(diagnosticLimit, 1, limits.diagnostics, "diagnostic cap");
  const packetBytes = options.packetBytes === undefined
    ? undefined
    : count(options.packetBytes, 1, limits.stream, "delivery byte limit");

  const sessions = Array.from(new Set(Array.from(requested, id => code(id)))).sort((a, b) => a.localeCompare(b, "en"));

  const diagnostics: SourceDiagnostic[] = collection.sources.flatMap(source =>
    source.issues.map(issue => ({ source: source.id, from: issue.from, to: issue.to, reason: issue.reason })));
  const listedDiagnostics = diagnostics.slice(0, diagnosticLimit);
  const diagnosticTotal = collection.sources.reduce((sum, source) => sum + source.rejected, 0);

  const groups: BatchGroup[] = sessions.map(session => {
    const result = assess(collection, session, at);
    const known = result.status === "unknown" ? null : result;
    const receipt = result.status === "ready" ? issue(collection, session, at) : null;
    const gaps = collectGaps(collection, at, result);
    const groupSources = Array.from(new Set((known?.evidence ?? []).map(ref => ref.origin)))
      .sort((a, b) => a.localeCompare(b, "en"));
    const group: BatchGroup = {
      session,
      status: result.status,
      ...(known ? { classId: known.classId } : {}),
      receipt,
      receiptDigest: receipt?.digest ?? null,
      problems: known ? known.problems : [],
      gapCount: gaps.length,
      gaps,
      evidenceCount: known?.evidence.length ?? 0,
      sources: groupSources,
    };
    if (packetBytes !== undefined && receipt) {
      const packet = studyPacket(collection, receipt, packetBytes);
      group.packet = packet.ready
        ? { ready: true, bytes: packet.bytes, digest: packet.digest }
        : { ready: false, reason: packet.reason, ...(packet.required === undefined ? {} : { required: packet.required }) };
    }
    return group;
  });

  const totals: BatchTotals = {
    groups: groups.length,
    signed: groups.filter(group => group.receipt !== null).length,
    pending: groups.filter(group => group.status === "pending").length,
    unknown: groups.filter(group => group.status === "unknown").length,
    gaps: groups.reduce((sum, group) => sum + group.gapCount, 0),
    diagnostics: diagnosticTotal,
    sources: collection.sources.length,
  };

  const payload = {
    type: "teaching-batch/1" as const,
    sessions,
    at,
    diagnosticLimit,
    ...(packetBytes === undefined ? {} : { packetBytes }),
    totals,
    groups,
    diagnostics: listedDiagnostics,
    omittedDiagnostics: diagnosticTotal - listedDiagnostics.length,
  };
  return { ...payload, digest: hash(canonical(payload)) };
}

export interface BatchReplay {
  digestMatches: boolean;
  reportDigest: string;
  replayDigest: string;
  receipts: { session: string; signed: boolean; valid: boolean; reason?: string }[];
  allReceiptsValid: boolean;
}

/** Re-run the batch decision from the raw archive and independently verify each receipt. */
export function replayBatch(collection: Collection, report: BatchReport): BatchReplay {
  const fresh = batchSignOff(collection, report.sessions, report.at, {
    diagnosticLimit: report.diagnosticLimit,
    ...(report.packetBytes === undefined ? {} : { packetBytes: report.packetBytes }),
  });
  const receipts = report.groups.map(group => {
    if (!group.receipt) {
      return { session: group.session, signed: false, valid: false };
    }
    const check = verify(collection, group.receipt);
    return {
      session: group.session,
      signed: true,
      valid: check.valid,
      ...(check.valid ? {} : { reason: check.reason }),
    };
  });
  return {
    digestMatches: fresh.digest === report.digest,
    reportDigest: report.digest,
    replayDigest: fresh.digest,
    receipts,
    allReceiptsValid: receipts.every(row => !row.signed || row.valid),
  };
}

/** Parse and validate a persisted batch report (structural shape only; digest is replayed). */
export function asBatchReport(value: unknown): BatchReport {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new RangeError("expected a batch report object");
  }
  const row = value as Record<string, unknown>;
  if (row.type !== "teaching-batch/1" || !Array.isArray(row.sessions) || !Array.isArray(row.groups)) {
    throw new RangeError("unrecognized batch report");
  }
  return value as BatchReport;
}
