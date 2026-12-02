import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { MemoryAuditLog } from "../src/audit.js";
import {
  CantorGiveups,
  confirmationFileName,
  confirmationKind,
  errorLine,
  gmailHexId,
  isCantorConfirmation,
  parseCsv,
  parseGiveupDecision,
  type GiveupConfig,
  type LabelBody,
  type LabelMailbox,
  type LabelMessage,
  type Runner,
} from "../src/giveups.js";

// A Cantor "Detail Confirmation" as it arrives over IMAP (shortened).
const confirmation = (ref = "00000951803ORHK1", kind = "NEW") => `
Email confirmation

[cid:image001.gif@01DD6D13.14DFA430]
This is a ${kind} confirmation

Email Address:
supportequitieshk@cantor.com<mailto:supportequitieshk@cantor.com>
Our Ref:
${ref}

We have BOUGHT for you as AGENT


5,000 of 5,000 shares in Z.AI CO LTD CNY0.1 H at a price of HKD 492.4
Net Consideration:
HKD
2,467,133.27
`;

const CANTOR = "#Support - Cantor Fitzgerald Equities - HK <SupportEquitiesHK@cantor.com>";
const NOW = new Date("2026-12-01T10:00:00Z"); // 18:00 in Hong Kong

test("giveups: ids, confirmations, decisions, errors, CSV", () => {
  assert.equal(gmailHexId(BigInt("0x1a1a99c44d9cde81").toString()), "1a1a99c44d9cde81");
  assert.equal(confirmationFileName("1a1a99c44d9cde81", 1), "gmail_1a1a99c44d9cde81.txt");
  assert.equal(confirmationFileName("1a1a99c44d9cde81", 2), "gmail_1a1a99c44d9cde81_2.txt");

  assert.ok(isCantorConfirmation({ text: confirmation(), from: CANTOR }));
  // Forwarded by Leo: Gmail's plain text has *bold* markers and the Cantor address only in the body.
  const forwarded = `Best Regards,\nLeo\n---------- Forwarded message ---------\nFrom: <\nSupportEquitiesHK@cantor.com>\n*Email* confirmation\n*This is a NEW confirmation*\n*We have BOUGHT for you as AGENT*`;
  assert.ok(isCantorConfirmation({ text: forwarded, from: "Leo Lee <leo.lee@easteagle-am.com>" }));
  assert.equal(confirmationKind(forwarded), "NEW");
  assert.equal(confirmationKind(confirmation("x", "AMENDED")), "AMENDED");
  assert.ok(!isCantorConfirmation({ text: "Daily Swap Statement CFC902", from: "CFE Prime Reports <cfeprimereports@cantor.co.uk>" }));
  assert.ok(!isCantorConfirmation({ text: "We have BOUGHT for you", from: "someone@example.com" }));

  assert.deepEqual(parseGiveupDecision("APPROVE C4821"), { code: "C4821", decision: "approve" });
  assert.deepEqual(parseGiveupDecision(" reject c4821. "), { code: "C4821", decision: "reject" });
  assert.deepEqual(parseGiveupDecision("*APPROVE* C4821"), { code: "C4821", decision: "approve" });
  assert.equal(parseGiveupDecision("APPROVE AB12"), undefined); // the trading program's order codes
  assert.equal(parseGiveupDecision("APPROVE C482"), undefined);
  assert.equal(parseGiveupDecision("please APPROVE C4821"), undefined);

  const traceback = 'Traceback (most recent call last):\n  File "x.py", line 3\nValueError: 00000951803ORHK1: a.txt disagrees with b.pdf on [\'net\']\n';
  assert.equal(errorLine(traceback), "ValueError: 00000951803ORHK1: a.txt disagrees with b.pdf on ['net']");
  assert.equal(errorLine("Checked x\nERROR: 20261201.csv is already in the upload log - not uploading again"), "ERROR: 20261201.csv is already in the upload log - not uploading again");

  assert.deepEqual(parseCsv('a,b,c\r\n1,"Z.AI CO, LTD","3,894.50"\r\n'), [["a", "b", "c"], ["1", "Z.AI CO, LTD", "3,894.50"]]);
});

class FakeMailbox implements LabelMailbox {
  reads = 0;
  constructor(public messages: (LabelMessage & LabelBody)[]) {}
  async list() {
    return this.messages.map(({ uid, emailId, threadId, time }) => ({ uid, emailId, threadId, time }));
  }
  async body(uid: number) {
    this.reads++;
    const m = this.messages.find((x) => x.uid === uid)!;
    return { text: m.text, from: m.from, date: m.date };
  }
}

const TRADES_HEAD = "our_ref,account,side,qty,security,ccy,price,trade_date,settle_date,net,ticker,isin";
const tradeRow = (ref: string, date = "20261201") => `${ref},DFCDF.HK,BOUGHT,5000.0,"Z.AI CO, LTD",HKD,492.4,${date},20261203,2467133.27,2513.HK,CNE100007DH9`;
const UPLOAD = 'IB Acct #,Symbol\r\nU9821772,2513,"2,467,133.27"\r\n';

/** A middle-office folder with one confirmation already saved, and fake versions of its three scripts. */
function setup(opts: { parseFails?: boolean; uploadFails?: string[] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "giveups-"));
  const mo = path.join(root, "MiddleOffice");
  const uploadDir = path.join(root, "Trade Upload");
  fs.mkdirSync(path.join(mo, "inbox", "2026-11-05", "Cantor"), { recursive: true });
  fs.mkdirSync(path.join(mo, "books", "cantor"), { recursive: true });
  fs.mkdirSync(uploadDir);
  fs.writeFileSync(path.join(mo, "inbox", "2026-11-05", "Cantor", "gmail_aaa.txt"), "Source: ...\nold");
  fs.writeFileSync(path.join(mo, "books", "cantor", "trades.csv"), `${TRADES_HEAD}\n${tradeRow("OLD1", "20261105")}\n`);
  const calls: { script: string; args: string[] }[] = [];
  const uploadFails = [...(opts.uploadFails ?? [])];
  const run: Runner = async (_py, script, args) => {
    const name = path.basename(script);
    calls.push({ script: name, args });
    if (name === "cantor_confirm.py") {
      if (opts.parseFails) return { code: 1, out: "Traceback (most recent call last):\nValueError: NEW1: net 1 != principal +/- charges 2" };
      fs.writeFileSync(path.join(mo, "books", "cantor", "trades.csv"), `${TRADES_HEAD}\n${tradeRow("OLD1", "20261105")}\n${tradeRow("NEW1")}\n`);
      return { code: 0, out: "2 Cantor trades" };
    }
    if (name === "cantor_giveup_upload.py") {
      const f = path.join(uploadDir, "20261201.csv");
      if (!fs.existsSync(f)) fs.writeFileSync(f, UPLOAD);
      return { code: 0, out: "20261201.csv: Buy 5000 2513" };
    }
    if (args.includes("--dry-run")) return { code: 0, out: "Checked" };
    const fail = uploadFails.shift();
    return fail ? { code: 1, out: `Checked\nERROR: ${fail}` } : { code: 0, out: "Uploaded" };
  };
  const cfg: GiveupConfig = { label: "Cantor Statements", to: "Leo", middleOfficeDir: mo, uploadDir, python: "python", checkEveryMinutes: 30 };
  const audit = new MemoryAuditLog();
  let now = NOW;
  const desk = () => new CantorGiveups(cfg, path.join(root, "data", "giveups.json"), audit, run, () => now);
  return { root, mo, uploadDir, calls, audit, desk, setNow: (d: Date) => (now = d) };
}

const msg = (uid: number, thread: string, text = confirmation(), from = CANTOR): LabelMessage & LabelBody => ({
  uid, emailId: `e${uid}`, threadId: thread, time: uid * 1000, text, from, date: new Date("2026-12-01T09:58:12.000Z"),
});

test("giveups: a new confirmation is saved, booked, and offered for upload; APPROVE uploads it once", async () => {
  const { mo, uploadDir, calls, desk: make } = setup();
  const desk = make();
  const mailbox = new FakeMailbox([msg(1, "aaa"), msg(2, "bbb"), msg(3, "ccc", "Daily Swap Statement", "x@cantor.co.uk")]);

  const report = await desk.check(mailbox);
  const saved = path.join(mo, "inbox", "2026-12-01", "Cantor", "gmail_bbb.txt");
  assert.equal(fs.readFileSync(saved, "utf8"), `Source: Gmail label "Cantor Statements", thread bbb, message date 2026-12-01T09:58:12Z\n${confirmation()}`);
  assert.ok(!fs.existsSync(path.join(mo, "inbox", "2026-12-01", "Cantor", "gmail_aaa.txt")), "thread aaa was already saved");
  assert.ok(!fs.existsSync(path.join(mo, "inbox", "2026-12-01", "Cantor", "gmail_ccc.txt")), "not a confirmation");
  assert.deepEqual(calls.map((c) => c.script), ["cantor_confirm.py", "cantor_giveup_upload.py", "ib_giveup_ftp_upload.py"]);
  assert.deepEqual(calls[2].args, [path.join(uploadDir, "20261201.csv"), "--dry-run"]);
  assert.ok(report);
  assert.match(report, /1 new confirmation saved/);
  assert.match(report, /• 1 Dec 2026 BOUGHT 5,000 2513\.HK \(Z\.AI CO, LTD\) @ HKD 492\.4, net HKD 2,467,133\.27, settles 3 Dec 2026 \(ref NEW1\)/);
  assert.ok(!report.includes("OLD1"));
  assert.ok(report.includes(UPLOAD.trimEnd()));
  const sha = crypto.createHash("sha256").update(UPLOAD).digest("hex");
  assert.ok(report.includes(`SHA-256 ${sha}`));
  const code = /APPROVE (C\d{4})/.exec(report)![1];
  assert.deepEqual(desk.unsent, [report]);

  // Nothing new next time, and known messages aren't downloaded again.
  const reads = mailbox.reads;
  assert.equal(await desk.check(mailbox), undefined);
  assert.equal(mailbox.reads, reads);

  // The code survives a restart; APPROVE uploads exactly the file and hash shown.
  const again = make();
  assert.deepEqual(again.pendingCodes, [code]);
  assert.match(await again.decide(code.toLowerCase(), "approve", "Leo"), /✅ Uploaded to IB's FTP: 20261201\.csv/);
  assert.deepEqual(calls.at(-1)!.args, [path.join(uploadDir, "20261201.csv"), "--sha256", sha]);
  assert.match(await again.decide(code, "approve", "Leo"), /already approved and uploaded \(Leo/);
  assert.equal(calls.filter((c) => c.args.includes("--sha256")).length, 1);
  assert.match(await again.decide("C0000", "approve", "Leo"), /no IB give-up upload waiting under C0000/);
});

test("giveups: a failed upload can be retried; REJECT leaves the file", async () => {
  const { desk: make, calls } = setup({ uploadFails: ["could not connect to the FTP server"] });
  const desk = make();
  const code = /APPROVE (C\d{4})/.exec((await desk.check(new FakeMailbox([msg(2, "bbb")])))!)![1];
  const failed = await desk.decide(code, "approve", "Leo");
  assert.match(failed, /⚠️ Upload of 20261201\.csv failed: ERROR: could not connect to the FTP server/);
  assert.match(failed, new RegExp(`APPROVE ${code}\\* to try again`));
  assert.deepEqual(desk.pendingCodes, [code]);
  assert.match(await desk.decide(code, "approve", "Leo"), /✅ Uploaded/);
  assert.equal(calls.filter((c) => c.args.includes("--sha256")).length, 2);

  const other = setup();
  const d2 = other.desk();
  const code2 = /APPROVE (C\d{4})/.exec((await d2.check(new FakeMailbox([msg(2, "bbb")])))!)![1];
  assert.match(await d2.decide(code2, "reject", "Leo"), /❌ Not uploaded: 20261201\.csv/);
  assert.equal(other.calls.filter((c) => c.args.includes("--sha256")).length, 0);
  assert.match(await d2.decide(code2, "approve", "Leo"), /already rejected/);
});

test("giveups: parser errors, amended confirmations and old codes are never offered for upload", async () => {
  const bad = setup({ parseFails: true });
  const report = (await bad.desk().check(new FakeMailbox([msg(2, "bbb")])))!;
  assert.match(report, /cantor_confirm\.py stopped with an error\*, so there is nothing to upload:\nValueError: NEW1: net 1 != principal/);
  assert.ok(!/APPROVE/.test(report));
  assert.deepEqual(bad.calls.map((c) => c.script), ["cantor_confirm.py"]);

  const amended = setup();
  const r2 = (await amended.desk().check(new FakeMailbox([msg(2, "bbb", confirmation("NEW1", "AMENDED"))])))!;
  assert.match(r2, /an \*AMENDED\* confirmation/);
  assert.match(r2, /Not offered for upload/);
  assert.ok(!/APPROVE C/.test(r2));

  const old = setup();
  const desk = old.desk();
  const code = /APPROVE (C\d{4})/.exec((await desk.check(new FakeMailbox([msg(2, "bbb")])))!)![1];
  old.setNow(new Date(NOW.getTime() + 8 * 86400_000));
  assert.match(await desk.decide(code, "approve", "Leo"), /waited over 7 days/);
  assert.equal(old.calls.filter((c) => c.args.includes("--sha256")).length, 0);
});

test("giveups: a second confirmation in a thread gets _2; files saved meanwhile by Claude's task are skipped", async () => {
  const { mo, desk: make } = setup();
  const desk = make();
  const mailbox = new FakeMailbox([msg(1, "aaa"), msg(5, "aaa", confirmation("NEW2"))]);
  await desk.check(mailbox);
  assert.ok(fs.existsSync(path.join(mo, "inbox", "2026-12-01", "Cantor", "gmail_aaa_2.txt")));

  // Claude's scheduled task saved thread ddd first: the watch leaves it alone.
  fs.writeFileSync(path.join(mo, "inbox", "2026-12-01", "Cantor", "gmail_ddd.txt"), "Source: task\n...");
  mailbox.messages.push(msg(6, "ddd"));
  assert.equal(await desk.check(mailbox), undefined);
  assert.equal(fs.readFileSync(path.join(mo, "inbox", "2026-12-01", "Cantor", "gmail_ddd.txt"), "utf8"), "Source: task\n...");
});

test("giveups: reports wait until WhatsApp can take them", async () => {
  const { desk: make } = setup();
  const desk = make();
  await desk.check(new FakeMailbox([msg(2, "bbb")]));
  await assert.rejects(desk.flush(async () => {
    throw new Error("WhatsApp is not connected");
  }));
  assert.equal(desk.unsent.length, 1);
  const sent: string[] = [];
  await desk.flush(async (t) => void sent.push(t));
  assert.equal(sent.length, 1);
  assert.equal(make().unsent.length, 0);
});
