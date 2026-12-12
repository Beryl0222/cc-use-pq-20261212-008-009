import { archive } from "../src/observations/archive.js";
import { fingerprint, serializeEvidence, type Session, type Capture, type Weather, type Lecturer, type Reservation, type Audit, type Evidence } from "../src/observations/schema.js";
import { readLog } from "../src/xml/ledger-reader.js";
import { hash } from "../src/xml/tokenizer.js";

export function fragments(raw: Buffer, n: number) {
  const list = [];
  for (let at = 0; at < raw.length; at += n) {
    list.push(raw.subarray(at, at + n));
  }
  return list;
}

export function full(rows: Evidence[]) {
  return Buffer.from("<log>\n" + rows.map(serializeEvidence).join("\n") + "\n</log>");
}

export function project() {
  const session: Session = { kind: "session", id: "training", classId: "class-a", telescope: "sky-one",
    starts: 100, until: 160, region: "north", limit: 5 };
  const capture: Capture = { kind: "capture", id: "moon", session: session.id, from: 110, to: 119,
    label: "月海 & 土星 🌙", signal: 72, imageDigest: hash("mock-image") };
  const sky: Weather = { kind: "weather", id: "clear-noon", telescope: session.telescope,
    from: 100, to: 160, clarity: 79, calibrator: "meter-z" };
  const authorize: Lecturer = { kind: "lecturer", id: "course-teacher-a", educator: "tutor-one", classId: session.classId,
    from: 109, to: 190, scope: "capture" };
  const authorizeGroup: Lecturer = { ...authorize, id: "course-teacher-b", educator: "tutor-two", scope: "session" };
  const captureReview: Audit = { kind: "audit", id: "readback-moon", target: capture.id, at: 122, observer: authorize.educator,
    outcome: "accepted", snapshot: fingerprint(capture) };
  const sessionReview: Audit = { ...captureReview, id: "readback-class", target: session.id, at: 170, observer: authorizeGroup.educator,
    snapshot: fingerprint(session) };
  const reservation: Reservation = { kind: "reservation", id: "app-one", classId: session.classId, learner: "pupil-one",
    session: session.id, created: 85, seats: 4 };
  const sources = {
    session: [session, reservation],
    field: [capture, sky],
    teacher: [authorize, authorizeGroup, captureReview, sessionReview],
  };
  return { session, capture, sky, authorize, authorizeGroup, captureReview, sessionReview, reservation, sources };
}

export function logs(sources: Record<string, Evidence[]>, n = 17) {
  return archive(Object.entries(sources).map(([source, values]) => readLog(source, fragments(full(values), n))));
}

/**
 * A second, self-contained ready classroom group. `uid` is the group/session
 * identifier (and must satisfy the record code grammar); station source ids are
 * derived with a `-session/-field/-teacher` suffix so the two namespaces stay
 * distinct. It lets batch scenarios exercise several independent groups.
 */
export function groupFixture(uid: string) {
  if (!/^[a-z][a-z0-9-]{0,11}$/.test(uid)) {
    throw new RangeError("invalid group uid");
  }
  const session: Session = { kind: "session", id: uid, classId: `class-${uid}`,
    telescope: `sky-${uid}`, starts: 100, until: 160, region: "north", limit: 5 };
  const capture: Capture = { kind: "capture", id: `${uid}-moon`, session: session.id, from: 110, to: 119,
    label: `${uid} 月海 & 土星 🌙`, signal: 72, imageDigest: hash("mock-image-" + uid) };
  const sky: Weather = { kind: "weather", id: `${uid}-clear`, telescope: session.telescope,
    from: 100, to: 160, clarity: 79, calibrator: `meter-${uid}` };
  const authorize: Lecturer = { kind: "lecturer", id: `${uid}-teacher-a`, educator: `tutor-${uid}-1`,
    classId: session.classId, from: 109, to: 190, scope: "capture" };
  const authorizeGroup: Lecturer = { ...authorize, id: `${uid}-teacher-b`, educator: `tutor-${uid}-2`, scope: "session" };
  const captureReview: Audit = { kind: "audit", id: `${uid}-read-c`, target: capture.id, at: 122,
    observer: authorize.educator, outcome: "accepted", snapshot: fingerprint(capture) };
  const sessionReview: Audit = { kind: "audit", id: `${uid}-read-s`, target: session.id, at: 170,
    observer: authorizeGroup.educator, outcome: "accepted", snapshot: fingerprint(session) };
  const reservation: Reservation = { kind: "reservation", id: `${uid}-app`, classId: session.classId,
    learner: `pupil-${uid}-1`, session: session.id, created: 85, seats: 4 };
  const sources: Record<string, Evidence[]> = {
    [`${uid}-session`]: [session, reservation],
    [`${uid}-field`]: [capture, sky],
    [`${uid}-teacher`]: [authorize, authorizeGroup, captureReview, sessionReview],
  };
  return { uid, session, capture, sky, authorize, authorizeGroup, captureReview, sessionReview, reservation, sources };
}

/**
 * A raw `<log>` stream whose final multibyte character is cut in half (the
 * truncation lands one byte into a four-byte emoji inside the capture label),
 * reproducing a delivery that stopped in the middle of a record tail.
 */
export function halfCharacterCutStream(capture: Capture): Buffer {
  const complete = Buffer.from(serializeEvidence(capture));
  const emoji = Buffer.from("🌙");
  const at = complete.indexOf(emoji);
  if (at === -1) {
    throw new RangeError("fixture capture must contain a multibyte character");
  }
  const cut = at + 1;
  return Buffer.concat([Buffer.from("<log>\n"), complete.subarray(0, cut)]);
}
