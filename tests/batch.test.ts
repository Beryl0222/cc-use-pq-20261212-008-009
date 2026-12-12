import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { batchSignOff, replayBatch, type BatchReport, type BatchReplay } from "../src/lesson/batch.js";
import { command } from "../src/main.js";
import { archive } from "../src/observations/archive.js";
import { readLog } from "../src/xml/ledger-reader.js";
import { limits } from "../src/xml/tokenizer.js";
import { fragments, full, groupFixture, halfCharacterCutStream, logs, project } from "../examples/fixtures.js";

function collectionFrom(sources: Record<string, import("../src/observations/schema.js").Evidence[]>, chunk = 1) {
  return archive(Object.entries(sources).map(([id, rows]) => readLog(id, fragments(full(rows), chunk))));
}

test("batch signs every complete group and replays identically across shard sizes and request order", () => {
  const f = project();
  const cw = groupFixture("cw");
  const sources = { ...f.sources, ...cw.sources };
  const build = (n: number) => collectionFrom(sources, n);

  const report = batchSignOff(build(1), ["training", "cw"], 180);
  assert.equal(report.type, "teaching-batch/1");
  assert.deepEqual(report.sessions, ["cw", "training"]);
  assert.equal(report.totals.groups, 2);
  assert.equal(report.totals.signed, 2);
  assert.equal(report.totals.pending, 0);
  assert.equal(report.totals.unknown, 0);
  assert.equal(report.totals.gaps, 0);
  assert.equal(report.totals.diagnostics, 0);
  assert.equal(report.totals.sources, 6);
  for (const group of report.groups) {
    assert.ok(group.receipt, `${group.session} must receive a receipt`);
    assert.equal(group.receiptDigest, group.receipt?.digest);
    assert.equal(group.gapCount, 0);
  }

  const replay = replayBatch(build(193), report);
  assert.equal(replay.digestMatches, true);
  assert.equal(replay.allReceiptsValid, true);
  assert.deepEqual(replay.receipts.map(row => [row.session, row.valid]), [["cw", true], ["training", true]]);

  for (const chunk of [1, 2, 3, 17, 64, 121, 4096]) {
    assert.equal(batchSignOff(build(chunk), ["training", "cw"], 180).digest, report.digest, `chunk ${chunk}`);
  }
  assert.equal(batchSignOff(build(1), ["cw", "training"], 180).digest, report.digest);
});

test("batch preserves an exact weather gap and counts the true diagnostics behind the 200 row cap", () => {
  const f = project();
  const broken = logs({ ...f.sources, field: [f.capture, { ...f.sky, from: 111 }] }, 2);
  const report = batchSignOff(broken, ["training"], 180, { diagnosticLimit: 200 });
  assert.equal(report.totals.signed, 0);
  assert.equal(report.totals.pending, 1);

  const group = report.groups[0]!;
  assert.equal(group.status, "pending");
  assert.equal(group.receipt, null);
  const weatherGap = group.gaps.find(item => item.code === "weather-unobserved");
  assert.ok(weatherGap);
  assert.deepEqual([weatherGap!.from, weatherGap!.to], [110, 111]);
  assert.ok(weatherGap!.refs.some(ref => ref.origin === "field" && ref.ordinal === 1),
    "the gap must point back at the exact capture origin");

  const replay = replayBatch(broken, report);
  assert.equal(replay.digestMatches, true);
  assert.deepEqual(replay.receipts, [{ session: "training", signed: false, valid: false }]);

  // 250 malformed records produce 250 real faults; only 200 diagnostic rows are listed.
  const noise = Buffer.from("<log>" + "<bad-record/>".repeat(250) + "</log>");
  const noiseCollection = archive([readLog("noise", [noise])]);
  const capped = batchSignOff(noiseCollection, ["missing-group"], 180, { diagnosticLimit: 200 });
  assert.equal(capped.totals.diagnostics, 250);
  assert.equal(capped.diagnostics.length, 200);
  assert.equal(capped.omittedDiagnostics, 50);
  assert.equal(capped.groups[0]!.status, "unknown");
  assert.ok(capped.groups[0]!.gaps.some(gap => gap.code === "session-record-missing"));

  assert.throws(() => batchSignOff(noiseCollection, ["x"], 180, { diagnosticLimit: 201 }), /invalid diagnostic cap/);
  assert.throws(() => batchSignOff(noiseCollection, ["BAD ID"], 180), /invalid record identifier/);
  assert.throws(() => batchSignOff(noiseCollection, ["x"], 1_000_001), /review minute/);
});

test("a half-character truncated tail is quarantined and a retransmitted complete stream signs the group", () => {
  const cw = groupFixture("cw");
  const partRaw = halfCharacterCutStream(cw.capture);
  const partDoc = readLog("cw-part", fragments(partRaw, 1));
  assert.ok(partDoc.rejected >= 3, "the cut tail yields UTF-8, incomplete-record and enclosure faults");

  const partial = archive([
    partDoc,
    readLog("cw-session", fragments(full(cw.sources["cw-session"]!), 3)),
    readLog("cw-teacher", fragments(full(cw.sources["cw-teacher"]!), 3)),
  ]);
  const before = batchSignOff(partial, ["cw"], 180);
  const g0 = before.groups[0]!;
  assert.equal(g0.status, "pending");
  assert.equal(g0.receipt, null);
  assert.ok(g0.gaps.some(gap => gap.code === "capture-missing"));
  const utf8Fault = before.diagnostics.find(d => d.source === "cw-part" && /utf-8/i.test(d.reason));
  assert.ok(utf8Fault, "the half-character cut is reported as a fatal UTF-8 diagnostic");
  assert.equal(utf8Fault!.to, partRaw.length);
  assert.ok(utf8Fault!.from < utf8Fault!.to);

  // The complete delivery and an identical retransmission arrive under new origins.
  const buildComplete = (chunk: number) => archive([
    readLog("cw-part", fragments(partRaw, chunk)),
    readLog("cw-session", fragments(full(cw.sources["cw-session"]!), chunk)),
    readLog("cw-teacher", fragments(full(cw.sources["cw-teacher"]!), chunk)),
    readLog("cw-field", fragments(full(cw.sources["cw-field"]!), chunk)),
    readLog("cw-field-resend", fragments(full(cw.sources["cw-field"]!), chunk)),
  ]);
  const after = batchSignOff(buildComplete(5), ["cw"], 180);
  const g1 = after.groups[0]!;
  assert.equal(g1.status, "ready");
  assert.ok(g1.receipt);
  assert.ok(!g1.receipt!.witnesses.some(ref => ref.origin === "cw-part"),
    "unclosed tail evidence must not be mixed into the formal receipt");
  const moon = g1.receipt!.material.find(item => item.id === "cw-moon")!;
  assert.ok(moon.evidence.some(ref => ref.origin === "cw-field"));
  assert.ok(moon.evidence.some(ref => ref.origin === "cw-field-resend"), "retransmission witnesses are retained");

  const replay = replayBatch(buildComplete(1), after);
  assert.equal(replay.digestMatches, true);
  assert.equal(replay.allReceiptsValid, true);
  for (const chunk of [1, 2, 13, 257]) {
    assert.equal(batchSignOff(buildComplete(chunk), ["cw"], 180).digest, after.digest);
  }
});

test("the 16 MiB raw envelope scans a single source beyond the old 12 MiB ceiling", () => {
  assert.equal(limits.stream, 16 * 1024 * 1024);
  assert.equal(limits.collection, 16 * 1024 * 1024);
  const raw = Buffer.from("<log>" + "<bad/>".repeat(Math.ceil((13 * 1024 * 1024) / 6)) + "</log>");
  assert.ok(raw.length > 12 * 1024 * 1024 && raw.length < 16 * 1024 * 1024);
  const doc = readLog("wide", fragments(raw, 4096));
  assert.equal(doc.bytes, raw.length, "every raw byte is accounted for");
  assert.ok(!doc.issues.some(issue => issue.reason === "source byte ceiling reached"));
});

test("CLI batch writes receipts and gap manifests and batch-verify replays the report", async t => {
  const f = project();
  const directory = await mkdtemp(join(tmpdir(), "pq-batch-"));
  t.after(() => rm(directory, { recursive: true, force: true }));

  const writeStationFiles = async (sources: Record<string, import("../src/observations/schema.js").Evidence[]>) => {
    return Promise.all(Object.entries(sources).map(async ([key, rows]) => {
      const path = join(directory, `${key}.xml`);
      await writeFile(path, full(rows));
      return `${key}=${path}`;
    }));
  };

  const paths = await writeStationFiles(f.sources);
  const out = join(directory, "out");
  const result = (await command(["batch", "4", "180", "200", "training", "--out", out, "--bytes", "20000", ...paths])) as unknown as BatchReport & { written: string[] };
  assert.equal(result.totals.signed, 1);
  assert.equal(result.totals.pending, 0);
  assert.ok(result.written.some(path => path.endsWith("batch-report.json")));
  const reportPath = join(out, "batch-report.json");
  const onDisk = JSON.parse(await readFile(reportPath, "utf8")) as BatchReport;
  assert.equal(onDisk.digest, result.digest);
  assert.ok(await readFile(join(out, "training.receipt.json"), "utf8"));
  const packet = await readFile(join(out, "training.packet.xml"), "utf8");
  assert.match(packet, /^<log>/);

  const verified = (await command(["batch-verify", "4", reportPath, ...paths])) as unknown as BatchReplay;
  assert.equal(verified.digestMatches, true);
  assert.equal(verified.allReceiptsValid, true);

  // A broken station set produces a gap manifest instead of a receipt.
  const badSources = { ...f.sources, field: [f.capture, { ...f.sky, from: 111 }] };
  const badPaths = await writeStationFiles(badSources);
  const badOut = join(directory, "bad-out");
  const badResult = (await command(["batch", "2", "180", "200", "training", "--out", badOut, ...badPaths])) as unknown as BatchReport & { written: string[] };
  assert.equal(badResult.totals.signed, 0);
  assert.equal(badResult.totals.pending, 1);
  const manifest = JSON.parse(await readFile(join(badOut, "training.gaps.json"), "utf8")) as { gapCount: number; gaps: { code: string }[] };
  assert.equal(manifest.gapCount, 1);
  assert.equal(manifest.gaps[0]!.code, "weather-unobserved");
  const badVerify = await command(["batch-verify", "2", join(badOut, "batch-report.json"), ...badPaths]) as unknown as BatchReplay;
  assert.equal(badVerify.digestMatches, true);
  assert.deepEqual(badVerify.receipts, [{ session: "training", signed: false, valid: false }]);

  await assert.rejects(command(["batch", "4", "180", "200"]), /at least one group/);
  await assert.rejects(command(["batch", "4", "180", "200", "training"]), /station sources/);
  await assert.rejects(command(["batch", "4", "180", "201", "training", ...paths]), /invalid diagnostic cap/);
});
