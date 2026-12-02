// Cantor give-ups: Core Dragon Fund trades executed at Cantor Fitzgerald and settled at IB (account U9821772).
// Cantor emails a "Detail Confirmation" for each trade, and it lands under a Gmail label ("Cantor Statements") in
// the assistant's mailbox, straight from Cantor or forwarded by Leo. This module replaces checking for them on a
// timer:
//   1. It keeps an IMAP connection open on that label (IDLE), so Gmail tells it within seconds when a message arrives.
//   2. It saves each new confirmation in the middle-office inbox as <inbox>\<today>\Cantor\gmail_<threadId>.txt
//      (_2, _3 ... for later confirmations in the same thread), never overwriting. A confirmation whose file is
//      already in any date folder (for example saved by Claude's scheduled task) is skipped.
//   3. It runs the middle office's own scripts: cantor_confirm.py (trade book), cantor_giveup_upload.py (IB upload
//      file) and ib_giveup_ftp_upload.py --dry-run (local checks).
//   4. It sends the new trades and each upload file, with its SHA-256 and a code such as C4821, to Leo.
//   5. On "APPROVE C4821" from an approver it uploads exactly those files to IB's FTP with ib_giveup_ftp_upload.py
//      --sha256, which refuses a file that changed, is already in the upload log or is already on the server.
//      "REJECT C4821" leaves them. Nothing is uploaded without that reply.
// The mailbox is opened read-only (EXAMINE): nothing is marked read, moved or deleted. Email text is only data.

import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import type { AuditLog } from "./audit.js";
import { htmlToText, MailError } from "./mailbox.js";
import { hkParts } from "./schedule.js";

export interface GiveupConfig {
  // Gmail label the confirmations arrive under. Empty turns the watch off.
  label: string;
  // Staff name who gets the reports in a private chat. Empty means the first approver.
  to: string;
  middleOfficeDir: string;
  uploadDir: string;
  python: string;
  // How often to look again even without a push from Gmail (a safety net). Minutes.
  checkEveryMinutes: number;
}

export const GIVEUP_DEFAULTS: GiveupConfig = {
  label: "",
  to: "",
  middleOfficeDir: "X:\\Trading\\MiddleOffice",
  uploadDir: "X:\\Trading\\Trade Upload",
  python: "python",
  checkEveryMinutes: 30,
};

const PENDING_DAYS = 7;
const SKILL_HINT = "Please check it with Claude (skill middle-office-trade-booking).";

// ---- The label in the mailbox -----------------------------------------------------------------------------------

export interface LabelMessage {
  uid: number;
  emailId: string; // Gmail message id, hex as in the Gmail API
  threadId: string; // Gmail thread id, hex as in the Gmail API (and in the saved file names)
  time: number; // when Gmail received it, ms
}

export interface LabelBody {
  text: string;
  from: string;
  date?: Date; // the email's Date header
}

export interface LabelMailbox {
  list(): Promise<LabelMessage[]>;
  body(uid: number): Promise<LabelBody>;
}

/** Gmail's IMAP ids (X-GM-MSGID, X-GM-THRID) are decimal; the Gmail API and the saved file names use hex. */
export const gmailHexId = (decimal: string) => BigInt(decimal).toString(16);

/** A persistent read-only IMAP connection to one Gmail label. Gmail pushes new messages to it while it idles. */
export class ImapLabelWatcher implements LabelMailbox {
  private client?: ImapFlow;
  onNewMail: () => void = () => {};
  onClosed: () => void = () => {};

  constructor(
    readonly address: string,
    private appPassword: string,
    readonly label: string,
    private server: { host: string; port: number; secure: boolean } = { host: "imap.gmail.com", port: 993, secure: true },
  ) {}

  get connected(): boolean {
    return Boolean(this.client?.usable);
  }

  async connect(): Promise<void> {
    if (this.connected) return;
    const client = new ImapFlow({
      ...this.server,
      auth: { user: this.address, pass: this.appPassword.replace(/\s/g, "") },
      logger: false,
      maxIdleTime: 9 * 60_000, // Gmail drops an IDLE after about 29 minutes; start a fresh one well before that
    });
    client.on("error", () => {}); // a dropped connection also emits "close", which is what we act on
    client.on("exists", (e: { count: number; prevCount: number }) => {
      if (e.count > e.prevCount) this.onNewMail();
    });
    client.on("close", () => {
      if (this.client !== client) return;
      this.client = undefined;
      this.onClosed();
    });
    try {
      await client.connect();
    } catch (err) {
      const e = err as { authenticationFailed?: boolean; responseText?: string };
      if (e.authenticationFailed) throw new MailError("Gmail refused the login. Check the app password in .env, and that IMAP is on for this mailbox.");
      throw new MailError(`Couldn't connect to the mailbox: ${e.responseText ?? String(err)}`);
    }
    const want = this.label.trim().toLowerCase();
    const box = (await client.list()).find((b) => b.path.toLowerCase() === want || b.name.toLowerCase() === want);
    if (!box) {
      await client.logout().catch(() => client.close());
      throw new MailError(`There's no Gmail label "${this.label}" in ${this.address}.`);
    }
    await client.mailboxOpen(box.path, { readOnly: true });
    this.client = client;
  }

  private open(): ImapFlow {
    if (!this.client?.usable) throw new MailError("The mailbox connection is closed.");
    return this.client;
  }

  async list(): Promise<LabelMessage[]> {
    const client = this.open();
    if (!client.mailbox || !client.mailbox.exists) return [];
    const found = await client.fetchAll("1:*", { uid: true, emailId: true, threadId: true, internalDate: true });
    return found
      .filter((m) => m.emailId && m.threadId)
      .map((m) => ({ uid: m.uid, emailId: gmailHexId(m.emailId!), threadId: gmailHexId(m.threadId!), time: new Date(m.internalDate ?? 0).getTime() }));
  }

  async body(uid: number): Promise<LabelBody> {
    const m = await this.open().fetchOne(String(uid), { uid: true, source: true }, { uid: true });
    if (!m || !m.source) throw new MailError(`Email ${uid} is no longer under "${this.label}".`);
    const mail = await simpleParser(m.source);
    return { text: mail.text || (mail.html ? htmlToText(mail.html) : ""), from: mail.from?.text ?? "", date: mail.date };
  }

  async close(): Promise<void> {
    const client = this.client;
    this.client = undefined;
    await client?.logout().catch(() => client.close());
  }
}

// ---- Confirmations ------------------------------------------------------------------------------------------------

const flat = (text: string) => text.replace(/\*/g, "").replace(/\s+/g, " ");

/** A Cantor "Detail Confirmation" (sent by Cantor HK equities support, or forwarded). */
export function isCantorConfirmation(b: LabelBody): boolean {
  return /We have (BOUGHT|SOLD) for you/.test(flat(b.text)) && /supportequitieshk@cantor\.com/i.test(`${b.from}\n${b.text}`);
}

/** "NEW", "AMENDED", "CANCELLED"... from "This is a NEW confirmation". */
export function confirmationKind(text: string): string {
  return /This is an? (\w+) confirmation/i.exec(flat(text))?.[1]?.toUpperCase() ?? "";
}

/** The file name for the n-th confirmation in a thread: gmail_<thread>.txt, then gmail_<thread>_2.txt, ... */
export const confirmationFileName = (thread: string, n: number) => `gmail_${thread}${n > 1 ? `_${n}` : ""}.txt`;

/** Lower-cased names of the gmail_*.txt files already in any <inbox>\<date>\Cantor folder. */
export function savedConfirmationFiles(inboxDir: string): Set<string> {
  const names = new Set<string>();
  let days: string[];
  try {
    days = fs.readdirSync(inboxDir);
  } catch {
    throw new Error(`Can't read ${inboxDir}. Is the X: drive connected?`);
  }
  for (const day of days) {
    let files: string[];
    try {
      files = fs.readdirSync(path.join(inboxDir, day, "Cantor"));
    } catch {
      continue;
    }
    for (const f of files) if (/^gmail_.+\.txt$/i.test(f)) names.add(f.toLowerCase());
  }
  return names;
}

// ---- Approvals ---------------------------------------------------------------------------------------------------

/** "APPROVE C4821" / "reject c4821". Codes are C and 4 digits, so they never clash with the trading program's. */
export function parseGiveupDecision(text: string): { code: string; decision: "approve" | "reject" } | undefined {
  const m = /^\s*\*?(approve|reject)\*?\s+\*?(C\d{4})\*?\s*[.!]?\s*$/i.exec(text);
  return m ? { code: m[2].toUpperCase(), decision: m[1].toLowerCase() as "approve" | "reject" } : undefined;
}

// ---- Running the middle office's scripts -------------------------------------------------------------------------

export interface RunResult {
  code: number;
  out: string;
}
export type Runner = (python: string, script: string, args: string[]) => Promise<RunResult>;

export const runPython: Runner = (python, script, args) =>
  new Promise((resolve) => {
    execFile(
      python,
      [script, ...args],
      { cwd: path.dirname(script), timeout: 5 * 60_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, PYTHONIOENCODING: "utf-8" } },
      (err, stdout, stderr) => {
        const out = `${stdout ?? ""}${stderr ?? ""}`.trim();
        if (!err) return resolve({ code: 0, out });
        const code = typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : 1;
        resolve({ code, out: out || err.message });
      },
    );
  });

/** The line that says what went wrong: "ERROR: ..." or a Python exception, else the last few lines. */
export function errorLine(out: string): string {
  const lines = out.split(/\r?\n/).map((l) => l.trimEnd()).filter(Boolean);
  const hit = [...lines].reverse().find((l) => /^(ERROR:|[\w.]*(Error|Exception)\b)/.test(l));
  return hit ?? (lines.slice(-3).join("\n") || "(no output)");
}

export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  const s = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c !== '"') field += c;
      else if (s[i + 1] === '"') (field += '"'), i++;
      else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === ",") row.push(field), (field = "");
    else if (c === "\r" || c === "\n") {
      if (c === "\r" && s[i + 1] === "\n") i++;
      row.push(field), rows.push(row), (row = []), (field = "");
    } else field += c;
  }
  if (field || row.length) row.push(field), rows.push(row);
  return rows;
}

function readTrades(file: string): Record<string, string>[] {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const [head, ...rows] = parseCsv(text);
  if (!head) return [];
  return rows.filter((r) => r.length === head.length).map((r) => Object.fromEntries(head.map((h, i) => [h, r[i]])));
}

function csvFiles(dir: string): Set<string> {
  try {
    return new Set(fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith(".csv")));
  } catch {
    return new Set();
  }
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const ymd = (d: string) => (/^\d{8}$/.test(d) ? `${Number(d.slice(6))} ${MONTHS[Number(d.slice(4, 6)) - 1]} ${d.slice(0, 4)}` : d);
const num = (s: string, dp?: number) => {
  const n = Number(s);
  if (!Number.isFinite(n)) return s;
  return n.toLocaleString("en-US", dp === undefined ? { maximumFractionDigits: 6 } : { minimumFractionDigits: dp, maximumFractionDigits: dp });
};

export function tradeLine(t: Record<string, string>): string {
  const security = t.security ? ` (${t.security})` : "";
  return `${ymd(t.trade_date)} ${t.side} ${num(t.qty)} ${t.ticker}${security} @ ${t.ccy} ${num(t.price)}, net ${t.ccy} ${num(t.net, 2)}, settles ${ymd(t.settle_date)} (ref ${t.our_ref})`;
}

// ---- The desk: state, checking, approvals ------------------------------------------------------------------------

interface UploadFile {
  path: string;
  sha256: string;
  uploaded?: string; // time, once on IB's FTP
}

interface Pending {
  code: string;
  created: string;
  files: UploadFile[];
}

interface Decided extends Pending {
  decision: "approve" | "reject" | "expired";
  by: string;
  time: string;
}

interface DeskState {
  // Gmail message id (hex) -> whether it is a Cantor confirmation. Messages here are not downloaded again.
  messages: Record<string, boolean>;
  pending: Pending[];
  decided: Decided[];
  // Reports not yet delivered on WhatsApp (sent in order once it is connected).
  unsent: string[];
}

const iso = (d: Date) => new Date(d.getTime() + 8 * 3600_000).toISOString().slice(0, 19) + "+08:00";

export class CantorGiveups {
  private state: DeskState = { messages: {}, pending: [], decided: [], unsent: [] };
  private uploading = new Set<string>();

  constructor(
    readonly cfg: GiveupConfig,
    private stateFile: string,
    private audit: AuditLog,
    private run: Runner = runPython,
    private now: () => Date = () => new Date(),
  ) {
    try {
      this.state = { ...this.state, ...JSON.parse(fs.readFileSync(stateFile, "utf8")) };
    } catch {
      // first run
    }
  }

  private save(): void {
    fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
    const tmp = `${this.stateFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2));
    fs.renameSync(tmp, this.stateFile);
  }

  private get inboxDir(): string {
    return path.join(this.cfg.middleOfficeDir, "inbox");
  }

  private script(...rel: string[]): string {
    return path.join(this.cfg.middleOfficeDir, ...rel);
  }

  get unsent(): readonly string[] {
    return this.state.unsent;
  }

  get pendingCodes(): string[] {
    return this.state.pending.map((p) => p.code);
  }

  /** Queues a message for Leo (delivered by flush). */
  tell(text: string): void {
    this.state.unsent.push(text);
    this.save();
  }

  /** Sends queued messages in order. Stops at the first failure; the rest wait for the next call. */
  async flush(send: (text: string) => Promise<void>): Promise<void> {
    while (this.state.unsent.length) {
      await send(this.state.unsent[0]);
      this.state.unsent.shift();
      this.save();
    }
  }

  /**
   * Looks at every message under the label, saves confirmations that aren't in the inbox yet, and if any were
   * saved runs the scripts and queues a report. Returns the report, or undefined when there was nothing new.
   */
  async check(mailbox: LabelMailbox): Promise<string | undefined> {
    const list = await mailbox.list();
    const bodies = new Map<number, LabelBody>();
    let learned = false;
    for (const m of list) {
      if (m.emailId in this.state.messages) continue;
      const b = await mailbox.body(m.uid);
      bodies.set(m.uid, b);
      this.state.messages[m.emailId] = isCantorConfirmation(b);
      learned = true;
    }
    if (learned) this.save();

    const already = savedConfirmationFiles(this.inboxDir);
    const threads = new Map<string, LabelMessage[]>();
    for (const m of list) threads.set(m.threadId, [...(threads.get(m.threadId) ?? []), m]);
    const saved: { file: string; kind: string }[] = [];
    for (const [thread, msgs] of threads) {
      const confirmations = msgs.filter((m) => this.state.messages[m.emailId]).sort((a, b) => a.time - b.time || a.uid - b.uid);
      for (const [i, m] of confirmations.entries()) {
        const name = confirmationFileName(thread, i + 1);
        if (already.has(name.toLowerCase())) continue;
        const body = bodies.get(m.uid) ?? (await mailbox.body(m.uid));
        const file = this.saveConfirmation(name, thread, body);
        if (file) saved.push({ file, kind: confirmationKind(body.text) });
      }
    }
    if (!saved.length) return undefined;
    const report = await this.process(saved);
    this.tell(report);
    return report;
  }

  private saveConfirmation(name: string, thread: string, b: LabelBody): string | undefined {
    const dir = path.join(this.inboxDir, hkParts(this.now()).date, "Cantor");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, name);
    const when = b.date && !Number.isNaN(b.date.getTime()) ? b.date.toISOString().replace(/\.\d{3}Z$/, "Z") : "unknown";
    try {
      fs.writeFileSync(file, `Source: Gmail label "${this.cfg.label}", thread ${thread}, message date ${when}\n${b.text}`, { encoding: "utf8", flag: "wx" });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") return undefined; // saved by someone else meanwhile
      throw err;
    }
    this.audit.record("giveup_saved", { file, thread });
    return file;
  }

  private async process(saved: { file: string; kind: string }[]): Promise<string> {
    const py = this.cfg.python;
    const tradesFile = this.script("books", "cantor", "trades.csv");
    const booked = new Set(readTrades(tradesFile).map((t) => t.our_ref));
    const uploadsBefore = csvFiles(this.cfg.uploadDir);
    const s = (n: number) => (n === 1 ? "" : "s");
    const lines = [`📈 *Cantor give-up*: ${saved.length} new confirmation${s(saved.length)} saved`, ...saved.map((x) => x.file)];
    const unusual = saved.filter((x) => x.kind !== "NEW");
    for (const x of unusual)
      lines.push("", `⚠️ ${path.basename(x.file)} is ${x.kind ? `an *${x.kind}* confirmation` : "not marked as a NEW confirmation"}. Check it against what was booked and uploaded before.`);

    const stop = (script: string, out: string) => {
      this.audit.record("giveup_error", { script, error: errorLine(out) });
      lines.push("", `⚠️ *${script} stopped with an error*, so there is nothing to upload:`, errorLine(out), SKILL_HINT);
      return lines.join("\n");
    };

    const parse = await this.run(py, this.script("parsers", "cantor_confirm.py"), []);
    if (parse.code !== 0) return stop("cantor_confirm.py", parse.out);
    const trades = readTrades(tradesFile).filter((t) => t.our_ref && !booked.has(t.our_ref));
    lines.push("", trades.length ? `New trade${s(trades.length)} in the trade book:` : "No new trade: already in the trade book.");
    for (const t of trades) lines.push(`• ${tradeLine(t)}`);

    const upload = await this.run(py, this.script("parsers", "cantor_giveup_upload.py"), []);
    if (upload.code !== 0) return stop("cantor_giveup_upload.py", upload.out);
    const created = [...csvFiles(this.cfg.uploadDir)].filter((f) => !uploadsBefore.has(f)).sort();
    if (!created.length) {
      lines.push("", "No new IB upload file (these trades are already in one).");
      this.audit.record("giveup_report", { saved: saved.map((x) => x.file), trades: trades.map((t) => t.our_ref), files: [] });
      return lines.join("\n");
    }

    const files: UploadFile[] = [];
    let checksFailed = false;
    for (const name of created) {
      const p = path.join(this.cfg.uploadDir, name);
      const data = fs.readFileSync(p);
      const sha256 = crypto.createHash("sha256").update(data).digest("hex");
      lines.push("", `IB upload file ${p}:`, "```", data.toString("utf8").trimEnd(), "```", `SHA-256 ${sha256}`);
      const check = await this.run(py, this.script("scripts", "ib_giveup_ftp_upload.py"), [p, "--dry-run"]);
      if (check.code !== 0) {
        checksFailed = true;
        lines.push(`⚠️ The upload check failed: ${errorLine(check.out)}`);
      }
      files.push({ path: p, sha256 });
    }
    this.audit.record("giveup_report", { saved: saved.map((x) => x.file), trades: trades.map((t) => t.our_ref), files });
    if (checksFailed || unusual.length) {
      lines.push("", `Not offered for upload. ${SKILL_HINT}`);
      return lines.join("\n");
    }
    const code = this.newCode();
    this.state.pending.push({ code, created: iso(this.now()), files });
    this.save();
    const them = files.length === 1 ? "it" : "them";
    lines.push("", `Reply *APPROVE ${code}* to upload ${them} to IB's FTP, or *REJECT ${code}* to leave ${them}.`);
    return lines.join("\n");
  }

  private newCode(): string {
    const used = new Set([...this.state.pending, ...this.state.decided].map((p) => p.code));
    for (;;) {
      const code = `C${crypto.randomInt(1000, 10000)}`;
      if (!used.has(code)) return code;
    }
  }

  private finish(p: Pending, decision: Decided["decision"], by: string): void {
    this.state.pending = this.state.pending.filter((x) => x !== p);
    this.state.decided = [...this.state.decided, { ...p, decision, by, time: iso(this.now()) }].slice(-50);
    this.save();
  }

  /** An approver's APPROVE / REJECT for a give-up code. Returns the reply. */
  async decide(code: string, decision: "approve" | "reject", by: string): Promise<string> {
    code = code.toUpperCase();
    const p = this.state.pending.find((x) => x.code === code);
    if (!p) {
      const d = [...this.state.decided].reverse().find((x) => x.code === code);
      if (!d) return `There's no IB give-up upload waiting under ${code}.`;
      const what = d.decision === "approve" ? "approved and uploaded" : d.decision === "reject" ? "rejected" : "expired";
      return `${code} was already ${what} (${d.by}, ${d.time.slice(0, 16).replace("T", " ")}). Nothing changed.`;
    }
    const names = p.files.map((f) => path.basename(f.path)).join(", ");
    if (this.uploading.has(code)) return `${code} (${names}) is being uploaded now.`;
    if (this.now().getTime() - Date.parse(p.created) > PENDING_DAYS * 86400_000) {
      this.finish(p, "expired", "-");
      this.audit.record("giveup_expired", { code, files: p.files });
      return `${code} (${names}) waited over ${PENDING_DAYS} days, so I've dropped it and uploaded nothing. ${SKILL_HINT}`;
    }
    if (decision === "reject") {
      this.finish(p, "reject", by);
      this.audit.record("giveup_rejected", { code, by, files: p.files });
      return `❌ Not uploaded: ${names}. ${p.files.length === 1 ? "It stays" : "They stay"} in ${this.cfg.uploadDir}.`;
    }

    this.uploading.add(code);
    try {
      const done: string[] = [];
      for (const f of p.files.filter((x) => !x.uploaded)) {
        const r = await this.run(this.cfg.python, this.script("scripts", "ib_giveup_ftp_upload.py"), [f.path, "--sha256", f.sha256]);
        const name = path.basename(f.path);
        if (r.code !== 0) {
          this.save();
          this.audit.record("giveup_upload_failed", { code, by, file: f.path, error: errorLine(r.out) });
          const before = done.length ? `✅ Uploaded ${done.join(", ")}.\n` : "";
          return `${before}⚠️ Upload of ${name} failed: ${errorLine(r.out)}\nNothing else was tried. Reply *APPROVE ${code}* to try again, or *REJECT ${code}* to leave it.`;
        }
        f.uploaded = iso(this.now());
        this.save();
        done.push(name);
        this.audit.record("giveup_uploaded", { code, by, file: f.path, sha256: f.sha256 });
      }
      this.finish(p, "approve", by);
      return `✅ Uploaded to IB's FTP: ${names}. Logged in ${path.join(this.cfg.uploadDir, "ib_ftp_upload_log.csv")}.`;
    } finally {
      this.uploading.delete(code);
    }
  }
}

// ---- Keeping the watch going -------------------------------------------------------------------------------------

export interface WatchDeps {
  send(text: string): Promise<void>;
  audit: AuditLog;
  log?: (text: string) => void;
}

/**
 * Runs the desk on the watcher's pushes, on a safety-net timer, and after reconnecting. If the mailbox or the drive
 * can't be reached for half an hour, Leo is told once, and again when it works.
 */
export class GiveupWatch {
  private busy = false;
  private again = false;
  private retryMs = 5_000;
  private retryTimer?: NodeJS.Timeout;
  private failingSince?: number;
  private toldDown = false;
  private lastError = "";

  constructor(
    private desk: CantorGiveups,
    private mailbox: ImapLabelWatcher,
    private deps: WatchDeps,
    private everyMinutes: number,
  ) {}

  start(): void {
    this.mailbox.onNewMail = () => void this.tick();
    this.mailbox.onClosed = () => this.later();
    setInterval(() => void this.tick(), Math.max(5, this.everyMinutes) * 60_000);
    setInterval(() => void this.flush(), 60_000);
    void this.tick();
  }

  private later(): void {
    if (this.retryTimer) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      void this.tick();
    }, this.retryMs);
  }

  async tick(): Promise<void> {
    if (this.busy) {
      this.again = true;
      return;
    }
    this.busy = true;
    try {
      do {
        this.again = false;
        await this.mailbox.connect();
        await this.desk.check(this.mailbox);
      } while (this.again);
      this.up();
    } catch (err) {
      this.down(err);
    } finally {
      this.busy = false;
    }
    await this.flush();
  }

  private up(): void {
    this.retryMs = 5_000;
    if (this.toldDown) this.desk.tell("✅ The Cantor confirmation watch is working again.");
    if (this.failingSince) this.deps.audit.record("giveup_watch_up", {});
    this.failingSince = undefined;
    this.toldDown = false;
    this.lastError = "";
  }

  private down(err: unknown): void {
    const error = err instanceof Error ? err.message : String(err);
    if (error !== this.lastError) {
      this.deps.audit.record("error", { where: "giveup_watch", error });
      this.deps.log?.(`Cantor give-ups: ${error}`);
      this.lastError = error;
    }
    this.failingSince ??= Date.now();
    if (!this.toldDown && Date.now() - this.failingSince > 30 * 60_000) {
      this.toldDown = true;
      this.desk.tell(`⚠️ I can't watch the Cantor confirmations right now: ${error}\nClaude's 6pm task still checks every weekday. I'll say when it's back.`);
    }
    void this.mailbox.close().catch(() => {});
    this.later();
    this.retryMs = Math.min(this.retryMs * 2, 5 * 60_000);
  }

  private async flush(): Promise<void> {
    try {
      await this.desk.flush(this.deps.send);
    } catch {
      // WhatsApp not connected; try again in a minute
    }
  }
}
