import { writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { code, count } from "./observations/schema.js";
import { locateOrigin, provenanceDiff } from "./observations/reconcile.js";
import { sourceStatus } from "./observations/archive.js";
import { instructorWindows, learnerHistory, sourceDependencies } from "./lesson/explain.js";
import { assess } from "./lesson/review.js";
import { batchSignOff, replayBatch, asBatchReport } from "./lesson/batch.js";
import { classReport, differences, instrumentReport } from "./lesson/registry.js";
import { loadBytes, loadJson, loadReceipt, workspace } from "./custody/read-files.js";
import { issue, proofReport, verify } from "./custody/snapshot.js";
import { certifyPacket, studyPacket } from "./custody/transcript.js";
import { limits } from "./xml/tokenizer.js";

const help = [
  "intake CHUNK LIMIT STATION=FILE...",
  "locate CHUNK ORIGIN ORDINAL STATION=FILE...",
  "changes CHUNK MAX PREVIOUS... -- CURRENT...",
  "review CHUNK SESSION AT STATION=FILE...",
  "dependencies CHUNK SESSION AT MAX STATION=FILE...",
  "learner CHUNK CLASS LEARNER AT MAX STATION=FILE...",
  "credential CHUNK CLASS INSTRUCTOR LEVEL LOW HIGH MAX STATION=FILE...",
  "class CHUNK CLASS AT LIMIT STATION=FILE...",
  "instrument CHUNK SCOPE FIRST LAST MAX STATION=FILE...",
  "save CHUNK SESSION AT RECEIPT STATION=FILE...",
  "verify CHUNK RECEIPT STATION=FILE...",
  "evidence CHUNK RECEIPT MAX STATION=FILE...",
  "send CHUNK RECEIPT BYTES STATION=FILE...",
  "check RECEIPT TRANSCRIPT",
  "compare CHUNK SESSION AT MAX PREVIOUS... -- CURRENT...",
  "batch CHUNK AT LIMIT [--bytes N] [--out DIR] SESSION... STATION=FILE...",
  "batch-verify CHUNK BATCH-REPORT STATION=FILE...",
].join("\n");

function num(raw: string, label: string, lo = 0, hi = 1_000_000) {
  if (!/^(0|[1-9][0-9]{0,8})$/.test(raw)) {
    throw new RangeError("invalid " + label);
  }
  return count(Number(raw), lo, hi, label);
}

function argument(values: string[], at: number) {
  if (!values[at]) {
    throw new RangeError("missing argument at " + (at + 1));
  }
  return values[at];
}

function parseBatchOptions(values: string[]) {
  const positional: string[] = [];
  let bytes: number | undefined;
  let out: string | undefined;
  for (let i = 0; i < values.length; i++) {
    const value = values[i]!;
    if (value === "--bytes") {
      bytes = num(argument(values, ++i), "delivery byte limit", 1, limits.stream);
    } else if (value === "--out") {
      out = argument(values, ++i);
    } else if (value.startsWith("--")) {
      throw new RangeError("unknown batch option " + value);
    } else {
      positional.push(value);
    }
  }
  return { positional, bytes, out };
}

export async function command(params: string[]) {
  const [action, n, ...args] = params;
  if (!action || action === "--help") {
    return help;
  }
  if (action === "check") {
    return certifyPacket(await loadBytes(argument(args, 0), limits.stream), await loadReceipt(n));
  }
  const size = num(n, "byte chunk", 1, 131072);
  const read = (files: string[]) => workspace(files, size);
  if (action === "locate") {
    return locateOrigin(await read(args.slice(2)), code(args[0]), num(args[1], "ordinal", 1, 8192));
  }
  if (action === "changes") {
    const divider = args.indexOf("--", 1);
    if (divider <= 1 || divider + 1 >= args.length || args.indexOf("--", divider + 1) !== -1) {
      throw new RangeError("separate original stations from current stations with --");
    }
    return provenanceDiff(await read(args.slice(1, divider)), await read(args.slice(divider + 1)), num(args[0], "limit", 1, 200));
  }
  if (action === "intake") {
    return sourceStatus(await read(args.slice(1)), num(args[0], "limit", 1, 200));
  }
  if (action === "verify" || action === "evidence" || action === "send") {
    const input = await loadReceipt(argument(args, 0));
    const archive = await read(args.slice(action === "verify" ? 1 : 2));
    if (action === "verify") {
      return verify(archive, input);
    }
    return action === "send" ? studyPacket(archive, input, num(args[1], "transfer access", 1, limits.stream))
      : proofReport(archive, input, num(args[1], "limit", 1, 200));
  }
  if (action === "batch") {
    const options = parseBatchOptions(args);
    const at = num(argument(options.positional, 0), "review time");
    const limit = num(argument(options.positional, 1), "diagnostic cap", 1, 200);
    const rest = options.positional.slice(2);
    const sessions = rest.filter(value => !value.includes("="));
    const files = rest.filter(value => value.includes("="));
    if (!sessions.length) {
      throw new RangeError("batch needs at least one group session id");
    }
    if (!files.length) {
      throw new RangeError("batch needs station sources written as id=path");
    }
    const table = await read(files);
    const report = batchSignOff(table, sessions, at, {
      diagnosticLimit: limit,
      ...(options.bytes === undefined ? {} : { packetBytes: options.bytes }),
    });
    const written: string[] = [];
    if (options.out) {
      await mkdir(options.out, { recursive: true });
      const reportPath = join(options.out, "batch-report.json");
      await writeFile(reportPath, JSON.stringify(report, null, 2) + "\n");
      written.push(reportPath);
      for (const group of report.groups) {
        if (group.receipt) {
          const receiptPath = join(options.out, group.session + ".receipt.json");
          await writeFile(receiptPath, JSON.stringify(group.receipt, null, 2) + "\n");
          written.push(receiptPath);
          if (options.bytes !== undefined) {
            const pack = studyPacket(table, group.receipt, options.bytes);
            if (pack.ready) {
              const packetPath = join(options.out, group.session + ".packet.xml");
              await writeFile(packetPath, pack.xml);
              written.push(packetPath);
            }
          }
        } else {
          const gapPath = join(options.out, group.session + ".gaps.json");
          await writeFile(gapPath, JSON.stringify({
            session: group.session, status: group.status, problems: group.problems,
            gapCount: group.gapCount, gaps: group.gaps,
          }, null, 2) + "\n");
          written.push(gapPath);
        }
      }
    }
    return { ...report, written };
  }
  if (action === "batch-verify") {
    const report = asBatchReport(await loadJson(argument(args, 0), limits.stream));
    const table = await read(args.slice(1));
    return replayBatch(table, report);
  }
  if (action === "learner") {
    return learnerHistory(await read(args.slice(4)), code(args[0]), code(args[1]), num(args[2], "time"), num(args[3], "limit", 1, 200));
  }
  if (action === "credential") {
    const level = args[2];
    if (level !== "capture" && level !== "session") {
      throw new RangeError("unknown approval scope");
    }
    return instructorWindows(await read(args.slice(6)), code(args[0]), code(args[1]), level,
      num(args[3], "start"), num(args[4], "end"), num(args[5], "limit", 1, 200));
  }
  const subject = code(args[0]);
  const at = num(args[1], "time");
  if (action === "review" || action === "save") {
    const table = await read(args.slice(action === "save" ? 3 : 2));
    if (action === "review") {
      return assess(table, subject, at);
    }
    const saved = issue(table, subject, at);
    if (!saved) {
      return { saved: false, review: assess(table, subject, at) };
    }
    await writeFile(argument(args, 2), JSON.stringify(saved) + "\n", { flag: "wx" });
    return { saved: true, certificate: saved };
  }
  if (action === "dependencies") {
    return sourceDependencies(await read(args.slice(3)), subject, at, num(args[2], "limit", 1, 200));
  }
  if (action === "class") {
    return classReport(await read(args.slice(3)), subject, at, num(args[2], "limit", 1, 200));
  }
  if (action === "instrument") {
    return instrumentReport(await read(args.slice(4)), subject, at, num(args[2], "last"), num(args[3], "limit", 1, 200));
  }
  if (action === "compare") {
    const delimiter = args.indexOf("--", 3);
    if (delimiter <= 3 || delimiter + 1 >= args.length || args.indexOf("--", delimiter + 1) !== -1) {
      throw new RangeError("separate original stations from current stations with --");
    }
    const before = await read(args.slice(3, delimiter));
    const after = await read(args.slice(delimiter + 1));
    return differences(before, after, subject, at, num(args[2], "limit", 1, 200));
  }
  throw new RangeError(help);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const result = await command(process.argv.slice(2));
    process.stdout.write((typeof result === "string" ? result : JSON.stringify(result, null, 2)) + "\n");
  } catch (error) {
    process.exitCode = 1;
    process.stderr.write((error instanceof Error ? error.message : String(error)) + "\n");
  }
}
