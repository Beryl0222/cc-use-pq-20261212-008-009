import assert from "node:assert/strict";
import { archive } from "../src/observations/archive.js";
import { readLog } from "../src/xml/ledger-reader.js";
import { batchSignOff, replayBatch } from "../src/lesson/batch.js";
import { certifyPacket, studyPacket } from "../src/custody/transcript.js";
import { fragments, full, groupFixture, halfCharacterCutStream, project } from "./fixtures.js";

/**
 * End-to-end replay of the intake story:
 *  - `training` is a complete group, plus a retransmitted copy of its field stream;
 *  - `cw` receives a first stream cut halfway through a multibyte record tail
 *    (`cw-part`) and a second, complete delivery (`cw-field`) that confirms it;
 *  - `gap` has a genuine weather hole (110-111) and must stay unsigned with an
 *    exact traceable gap.
 * The same raw bytes are re-read at several arbitrary chunk sizes; the batch
 * digest and every receipt must replay identically.
 */

const training = project();
const crosswind = groupFixture("cw");
const dawn = groupFixture("gap");
dawn.sources["gap-field"] = [dawn.capture, { ...dawn.sky, from: 111 }];

const rawSources: [string, Buffer][] = [
  // Complete training group, with the field stream retransmitted under a new origin.
  ["session", full(training.sources.session)],
  ["field", full(training.sources.field)],
  ["field-resend", full(training.sources.field)],
  ["teacher", full(training.sources.teacher)],
  // Crosswind: the partial first delivery (half-character cut) ...
  ["cw-part", halfCharacterCutStream(crosswind.capture)],
  // ... followed by the complete confirming delivery and the rest of its chain.
  ["cw-field", full(crosswind.sources["cw-field"]!)],
  ["cw-session", full(crosswind.sources["cw-session"]!)],
  ["cw-teacher", full(crosswind.sources["cw-teacher"]!)],
  // Dawn: everything is present except one unobserved weather minute window.
  ...Object.entries(dawn.sources).map(([id, rows]) => [id, full(rows)] as [string, Buffer]),
];

function build(chunk: number) {
  const docs = rawSources.map(([id, raw]) => readLog(id, fragments(raw, chunk)));
  return archive(docs);
}

const collection = build(3);
const report = batchSignOff(collection, ["training", "cw", "gap"], 180, {
  diagnosticLimit: 200,
  packetBytes: 20_000,
});

assert.equal(report.totals.groups, 3);
assert.equal(report.totals.signed, 2, "training and crosswind must be signed");
assert.equal(report.totals.pending, 1, "dawn must remain pending");
assert.equal(report.totals.unknown, 0);

const bySession = new Map(report.groups.map(group => [group.session, group]));
const cw = bySession.get("cw")!;
assert.ok(cw.receipt, "crosswind has the complete retransmitted chain");
assert.ok(!cw.receipt.witnesses.some(ref => ref.origin === "cw-part"),
  "the unclosed half-character tail must not enter the formal receipt");
assert.equal(cw.packet?.ready, true);
const cwPacket = studyPacket(collection, cw.receipt!, 20_000);
assert.equal(cwPacket.ready, true);
assert.equal(cwPacket.ready && certifyPacket(Buffer.from(cwPacket.xml), cw.receipt).valid, true);

const gap = bySession.get("gap")!;
assert.equal(gap.receipt, null);
const weatherGap = gap.gaps.find(item => item.code === "weather-unobserved");
assert.ok(weatherGap, "dawn has an exact unobserved weather gap");
assert.deepEqual([weatherGap!.from, weatherGap!.to], [110, 111]);
assert.ok(weatherGap!.refs.some(ref => ref.origin === "gap-field" && ref.ordinal === 1),
  "the gap points back at the exact capture range");

const diagnostics = report.diagnostics.filter(item => item.source === "cw-part");
assert.ok(diagnostics.length >= 2, "the truncated tail leaves physical diagnostics");
assert.ok(report.totals.diagnostics >= diagnostics.length);

const replay = replayBatch(collection, report);
assert.equal(replay.digestMatches, true);
assert.equal(replay.allReceiptsValid, true);

const digests = [1, 2, 7, 64, 4096].map(chunk => batchSignOff(build(chunk), ["training", "cw", "gap"], 180, {
  diagnosticLimit: 200, packetBytes: 20_000,
}).digest);
assert.deepEqual(new Set(digests).size, 1, "batch digest must survive every sharding");
assert.equal(digests[0], report.digest);

console.log(JSON.stringify({
  scenario: "pq-20261212-008-009 batch replay",
  digest: report.digest,
  totals: report.totals,
  omittedDiagnostics: report.omittedDiagnostics,
  chunkDigests: digests,
  replay: { digestMatches: replay.digestMatches, receipts: replay.receipts },
  groups: report.groups.map(group => ({
    session: group.session,
    status: group.status,
    receiptDigest: group.receiptDigest,
    gapCount: group.gapCount,
    sources: group.sources,
    gaps: group.gaps.map(item => ({ code: item.code, subject: item.subject, from: item.from, to: item.to })),
    packet: group.packet?.ready ? { ready: true, bytes: group.packet.bytes, digest: group.packet.digest } : group.packet,
  })),
}, null, 2));
