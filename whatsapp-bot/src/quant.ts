// Read-only window on Leo's quant trading program (repo quant-platform, run_live.py on this PC):
// is the live runner up, is it connected to the paper IB Gateway, its settings, the live strategy list,
// the latest daily records (books vs IB, account), the live positions file, the OMS database and the program's WhatsApp alerts.
//
// Nothing here can place, change or cancel an order. The OMS database is opened read-only and only SELECT
// queries are run, and the only commands run are "netstat" and "tasklist", which just list connections and
// processes. Text files in the folder can be changed with prepareEdit/applyEdit, which the assistant only
// calls after Leo's YES; the old version is kept in live\eileen-backups. Lines about paper/live trading
// (PAPER_ONLY, SEND_ORDERS, IB host/port/account, live ports) can never be changed this way.

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export class QuantError extends Error {}

/** Runs a command and returns what it printed. Swappable in tests. */
export type RunCommand = (cmd: string, args: string[]) => Promise<string>;

const runCommand: RunCommand = (cmd, args) =>
  new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 15_000, windowsHide: true, maxBuffer: 4_000_000 }, (err, stdout) =>
      err ? reject(err) : resolve(String(stdout)),
    );
  });

const MAX_READ_CHARS = 40_000;
const MAX_ROWS = 200;
const TEXT_EXT = new Set([".py", ".csv", ".json", ".md", ".txt", ".toml", ".bat", ".log", ".cfg", ".ini", ".yml", ".yaml"]);
// Never shown: secrets (hkfdb token), the environment, git internals, caches and bulky data.
const HIDDEN = new Set(["local_settings.py", ".env", ".git", ".venv", "venv", "__pycache__", ".idea", ".pytest_cache", "node_modules"]);
const SETTINGS_SHOWN = ["PAPER_ONLY", "SEND_ORDERS", "KILL_SWITCH", "IB_HOST", "IB_PORT", "IB_CLIENT_ID", "IB_ACCOUNT", "IB_MARKET_DATA_TYPE", "ALERT_TO", "APPROVER", "BORROW_RATE", "PORTFOLIO_CAPITAL_USD"];

// Leo's standing rule: paper only and no orders sent until he changes these himself.
const PROTECTED = /\b(PAPER_ONLY|SEND_ORDERS|IB_PORT|IB_HOST|IB_ACCOUNT|allow_live|4001|7496)\b/i;
const MAX_EDIT_CHARS = 200_000;

export interface QuantEdit {
  path: string;
  content?: string; // the whole new file
  edits?: { find: string; replace: string }[]; // or exact replacements, each found exactly once
}

/** Parses CSV text (quoted fields, commas and newlines inside quotes) into rows of objects keyed by the header. */
export function parseCsv(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  text = text.replace(/^﻿/, "");
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') (field += '"'), i++;
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") row.push(field), (field = "");
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field), rows.push(row), (row = []), (field = "");
    } else field += c;
  }
  if (field || row.length) row.push(field), rows.push(row);
  const [header, ...body] = rows.filter((r) => r.some((v) => v !== ""));
  if (!header) return [];
  return body.map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ""])));
}

/** Top-level one-line assignments in settings.py, e.g. PAPER_ONLY = True  # comment -> { PAPER_ONLY: "True" }. */
export function readSettings(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^([A-Z][A-Z0-9_]*)\s*=\s*(.+)$/.exec(line);
    if (!m) continue;
    let value = m[2];
    // Cut a trailing comment, but not a # inside quotes.
    let inQuote: string | null = null;
    for (let i = 0; i < value.length; i++) {
      const c = value[i];
      if (inQuote) {
        if (c === inQuote) inQuote = null;
      } else if (c === "'" || c === '"') inQuote = c;
      else if (c === "#") {
        value = value.slice(0, i);
        break;
      }
    }
    out[m[1]] = value.trim();
  }
  return out;
}

interface NetstatLine { proto: string; local: string; remote: string; state: string; pid: number }

/** Parses Windows "netstat -ano -p TCP" output. */
export function parseNetstat(text: string): NetstatLine[] {
  const out: NetstatLine[] = [];
  for (const line of text.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length === 5 && /^TCP/i.test(parts[0])) {
      out.push({ proto: parts[0], local: parts[1], remote: parts[2], state: parts[3].toUpperCase(), pid: Number(parts[4]) });
    }
  }
  return out;
}

const port = (addr: string) => Number(addr.slice(addr.lastIndexOf(":") + 1));

export interface QuantOptions {
  dir: string; // the quant-platform folder
  outboxDir?: string; // Eileen's outbox; quant-platform's alerts are kept in its sent and failed folders
  run?: RunCommand;
  now?: () => Date;
}

export class Quant {
  readonly dir: string;
  private outboxDir: string;
  private run: RunCommand;
  private now: () => Date;

  constructor(opts: QuantOptions) {
    this.dir = path.resolve(opts.dir);
    this.outboxDir = opts.outboxDir ? path.resolve(opts.outboxDir) : "";
    this.run = opts.run ?? runCommand;
    this.now = opts.now ?? (() => new Date());
  }

  private live(...p: string[]) {
    return path.join(this.dir, "live", ...p);
  }

  private readText(file: string): string | undefined {
    try {
      return fs.readFileSync(file, "utf8");
    } catch {
      return undefined;
    }
  }

  settings(): Record<string, string> {
    const all = readSettings(this.readText(path.join(this.dir, "settings.py")) ?? "");
    return Object.fromEntries(SETTINGS_SHOWN.filter((k) => k in all).map((k) => [k, all[k]]));
  }

  private paperPort(): number {
    return Number(readSettings(this.readText(path.join(this.dir, "settings.py")) ?? "").IB_PORT) || 4002;
  }

  private async processName(pid: number): Promise<string | undefined> {
    const csv = await this.run("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"]);
    const m = /^"([^"]+)","(\d+)"/m.exec(csv);
    return m && Number(m[2]) === pid ? m[1] : undefined;
  }

  /** Whether run_live.py is running (from its lock file) and whether a program is connected to the paper IB Gateway. */
  async runner(): Promise<Record<string, unknown>> {
    const lock = this.live("run_live.lock");
    const ibPort = this.paperPort();
    const out: Record<string, unknown> = { ib_port: ibPort };
    let pid = 0;
    if (!fs.existsSync(lock)) {
      out.running = false;
      out.note = "No live\\run_live.lock: run_live.py has not been started on this PC.";
    } else {
      out.last_started = fs.statSync(lock).mtime.toISOString();
      try {
        pid = Number(fs.readFileSync(lock, "utf8").trim()) || 0;
      } catch (err) {
        // On Windows the runner keeps the first byte of the lock file locked while it runs, so reading it fails.
        const code = (err as NodeJS.ErrnoException).code ?? "";
        out.running = ["EBUSY", "EACCES", "EPERM"].includes(code) ? true : "unknown";
      }
    }
    if (pid) {
      out.pid = pid;
      try {
        const name = await this.processName(pid);
        out.running = Boolean(name && /python/i.test(name));
        if (!out.running) out.note = "The process that last held the lock has ended: run_live.py is not running.";
      } catch (err) {
        out.running = "unknown";
        out.note = `Couldn't list processes: ${(err as Error).message}`;
      }
    }
    try {
      const lines = parseNetstat(await this.run("netstat", ["-ano", "-p", "TCP"]));
      out.paper_gateway_listening = lines.some((l) => l.state === "LISTENING" && port(l.local) === ibPort);
      out.live_gateway_4001_listening = lines.some((l) => l.state === "LISTENING" && port(l.local) === 4001);
      const clients = [...new Set(lines.filter((l) => l.state === "ESTABLISHED" && port(l.remote) === ibPort).map((l) => l.pid))];
      const named: { pid: number; process?: string }[] = [];
      for (const c of clients) named.push({ pid: c, process: await this.processName(c).catch(() => undefined) });
      out.programs_connected_to_paper_gateway = named;
      out.runner_connected_to_gateway = pid ? clients.includes(pid) : named.some((c) => /python/i.test(c.process ?? ""));
    } catch (err) {
      out.connections = `Couldn't list connections: ${(err as Error).message}`;
    }
    const stop = fs.existsSync(this.live("STOP"));
    out.stop_file = stop;
    if (stop) out.stop_note = "live\\STOP exists: the manual stop is on, no new orders.";
    return out;
  }

  strategies(): Record<string, string>[] {
    const text = this.readText(this.live("strategies.csv"));
    return text ? parseCsv(text) : [];
  }

  /** Dates (YYYY-MM-DD) that have daily records, newest first. */
  recordDates(): string[] {
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.live("records"));
    } catch {
      return [];
    }
    const dates = new Set(names.map((n) => /^(\d{4}-\d{2}-\d{2})_/.exec(n)?.[1]).filter((d): d is string => Boolean(d)));
    return [...dates].sort().reverse();
  }

  /** One day's records (latest if no date): strategy books, IB positions, IB account, targets. */
  records(date?: string): Record<string, unknown> {
    const dates = this.recordDates();
    const day = date ?? dates[0];
    if (!day) return { note: "No daily records yet (live\\records is empty). The runner writes them at 16:15 each trading day." };
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new QuantError("Give the date as YYYY-MM-DD.");
    const read = (kind: string) => {
      const text = this.readText(this.live("records", `${day}_${kind}.csv`));
      return text === undefined ? "missing" : parseCsv(text);
    };
    return {
      date: day,
      other_dates: dates.filter((d) => d !== day).slice(0, 10),
      strategies: read("strategies"),
      ib_positions: read("ib_positions"),
      ib_account: read("ib_account"),
      targets: read("targets"),
    };
  }

  /** Dates (YYYY-MM-DD) that have a saved positions snapshot in live\positions, newest first. */
  positionDates(): string[] {
    try {
      return fs.readdirSync(this.live("positions"))
        .map((n) => /^(\d{4}-\d{2}-\d{2})\.json$/.exec(n)?.[1])
        .filter((d): d is string => Boolean(d))
        .sort()
        .reverse();
    } catch {
      return [];
    }
  }

  /**
   * The live portfolio's positions from live\positions.json (latest) or live\positions\<date>.json, written by
   * run_live.py after 15:50 (stage "targets") and 16:15 (stage "close") each trading day: per stock target / books /
   * IB quantities, USD value and % of NetLiq, per strategy target and book, the account and the reconciliation.
   */
  positions(date?: string): Record<string, unknown> {
    if (date !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new QuantError("Give the date as YYYY-MM-DD.");
    const file = date ? this.live("positions", `${date}.json`) : this.live("positions.json");
    const others = this.positionDates().filter((d) => d !== date).slice(0, 10);
    const text = this.readText(file);
    if (text === undefined) {
      return {
        note: date
          ? `No positions file for ${date}.`
          : "No live\\positions.json yet. run_live.py writes it after 15:50 and 16:15 each trading day (from quant-platform PR #85 on; it needs that update and a restart of run_live.py).",
        other_dates: others,
      };
    }
    let snap: Record<string, unknown>;
    try {
      snap = JSON.parse(text);
    } catch {
      throw new QuantError("The positions file couldn't be read (not valid JSON). Try again in a moment.");
    }
    const modified = fs.statSync(file).mtime;
    const ageHours = (this.now().getTime() - modified.getTime()) / 3600_000;
    return {
      file: path.relative(this.dir, file),
      file_modified: modified.toISOString(),
      age_hours: Math.round(ageHours * 10) / 10,
      ...(!date && ageHours > 30 ? { stale_note: "This file is more than a day old: run_live.py may not have run since (holiday, weekend, or the runner is down - check quant_status)." } : {}),
      other_dates: others,
      ...snap,
    };
  }

  /** A short summary of the latest positions file, for status(). */
  private positionsSummary(): Record<string, unknown> {
    try {
      const p = this.positions();
      if (!("symbols" in p)) return p;
      const symbols = (p.symbols as Record<string, unknown>[]) ?? [];
      return {
        time: p.time, stage: p.stage, orders_sent: p.orders_sent, age_hours: p.age_hours, ...(p.stale_note ? { stale_note: p.stale_note } : {}),
        reconciled: p.reconciled, reconcile_breaks: p.reconcile_breaks,
        gross_usd: p.gross_usd, net_usd: p.net_usd, gross_pct_of_nav: p.gross_pct_of_nav, net_pct_of_nav: p.net_pct_of_nav,
        symbols: symbols.map((s) => ({ symbol: s.symbol, target_qty: s.target_qty, ib_qty: s.ib_qty, value_usd: s.value_usd, pct_of_nav: s.pct_of_nav })),
        more: "quant_positions has the per-strategy detail.",
      };
    } catch (err) {
      return { error: (err as Error).message };
    }
  }

  /** The trading program's own WhatsApp alerts (from Eileen's outbox sent and failed folders), newest first. */
  alerts(opts: { since?: string; level?: string; contains?: string; max?: number } = {}): Record<string, unknown>[] {
    if (!this.outboxDir) return [];
    const max = Math.min(Math.max(Number(opts.max) || 20, 1), 100);
    const out: Record<string, unknown>[] = [];
    for (const sub of ["sent", "failed"]) {
      let names: string[] = [];
      try {
        names = fs.readdirSync(path.join(this.outboxDir, sub)).filter((n) => n.toLowerCase().endsWith(".json"));
      } catch {
        continue;
      }
      for (const n of names) {
        try {
          const m = JSON.parse(fs.readFileSync(path.join(this.outboxDir, sub, n), "utf8"));
          if (!String(m.source ?? "").toLowerCase().startsWith("quant-platform")) continue;
          out.push({ time: m.time, level: m.level, to: m.to, text: m.text, ...(sub === "failed" ? { delivery: "failed" } : {}) });
        } catch {
          // unreadable file: skip
        }
      }
    }
    const since = opts.since ? Date.parse(opts.since) : NaN;
    const contains = opts.contains?.toLowerCase();
    return out
      .filter((m) => !opts.level || m.level === opts.level)
      .filter((m) => Number.isNaN(since) || Date.parse(String(m.time)) >= since)
      .filter((m) => !contains || String(m.text).toLowerCase().includes(contains))
      .sort((a, b) => Date.parse(String(b.time)) - Date.parse(String(a.time)))
      .slice(0, max);
  }

  /** Runs one SELECT on live\oms.sqlite, opened read-only. */
  async query(sql: string): Promise<Record<string, unknown>> {
    const text = sql.trim().replace(/;\s*$/, "");
    if (!/^(select|with)\b/i.test(text) || text.includes(";")) throw new QuantError("Only one SELECT query is allowed.");
    if (/\b(insert|update|delete|drop|alter|create|replace|attach|detach|pragma|vacuum|reindex)\b/i.test(text.replace(/'[^']*'/g, "''"))) {
      throw new QuantError("Only reading is allowed.");
    }
    const file = this.live("oms.sqlite");
    if (!fs.existsSync(file)) throw new QuantError("There is no live\\oms.sqlite yet.");
    let sqlite: typeof import("node:sqlite");
    try {
      sqlite = await import("node:sqlite");
    } catch {
      throw new QuantError("This Node.js can't read SQLite (needs Node 22.13 or later).");
    }
    const db = new sqlite.DatabaseSync(file, { readOnly: true });
    try {
      const rows = (db.prepare(text).all() as Record<string, unknown>[]).map((r) => ({ ...r }));
      return { rows: rows.slice(0, MAX_ROWS), total_rows: rows.length, ...(rows.length > MAX_ROWS ? { note: `First ${MAX_ROWS} rows only; narrow the query.` } : {}) };
    } catch (err) {
      throw new QuantError(`SQLite: ${(err as Error).message}`);
    } finally {
      db.close();
    }
  }

  /** Overview: runner and IB, settings, live list, latest records summary, OMS today, recent alerts. */
  async status(): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = { checked_at: this.now().toISOString() };
    out.runner = await this.runner();
    out.settings = this.settings();
    out.live_strategies = this.strategies().map((s) => ({
      strategy_id: s.strategy_id, strategy: s.strategy, code: s.code, capital_usd: s.capital_usd, start_date: s.start_date, enabled: s.enabled,
    }));
    const rec = this.records();
    out.positions = this.positionsSummary();
    out.latest_records = rec.date ? { date: rec.date, strategies: rec.strategies, ib_account: rec.ib_account, ib_positions: rec.ib_positions } : rec;
    const today = new Date(this.now().getTime() + 8 * 3600_000).toISOString().slice(0, 10);
    try {
      out.oms_today = {
        orders: (await this.query(`select time, symbol, side, qty, limit_price, status, filled_qty, avg_fill_price, reason from orders where time >= '${today}' order by time`)).rows,
        risk_events: (await this.query(`select * from risk_events where time >= '${today}' order by time`)).rows,
      };
    } catch (err) {
      out.oms_today = (err as Error).message;
    }
    out.recent_alerts = this.alerts({ max: 10 });
    return out;
  }

  private resolveInside(rel: string): string {
    const full = path.resolve(this.dir, rel.replace(/^[\\/]+/, ""));
    const back = path.relative(this.dir, full);
    if (back.startsWith("..") || path.isAbsolute(back)) throw new QuantError("That's outside the quant-platform folder.");
    if (back.split(/[\\/]/).some((p) => HIDDEN.has(p.toLowerCase()))) throw new QuantError("That file is private (secrets or internals) and can't be read.");
    return full;
  }

  list(rel = ""): Record<string, unknown> {
    const full = this.resolveInside(rel);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(full, { withFileTypes: true });
    } catch {
      throw new QuantError(`No folder ${rel || "."} in quant-platform.`);
    }
    const shown = entries.filter((e) => !HIDDEN.has(e.name.toLowerCase()));
    return {
      folder: rel || ".",
      folders: shown.filter((e) => e.isDirectory()).map((e) => e.name).sort(),
      files: shown
        .filter((e) => e.isFile())
        .map((e) => {
          const st = fs.statSync(path.join(full, e.name));
          return { name: e.name, size: st.size, modified: st.mtime.toISOString() };
        })
        .sort((a, b) => a.name.localeCompare(b.name))
        .slice(0, 300),
    };
  }

  read(rel: string, startChar = 0): Record<string, unknown> {
    const full = this.resolveInside(rel);
    if (!TEXT_EXT.has(path.extname(full).toLowerCase())) throw new QuantError("Only text files (.py, .csv, .json, .md, .txt, .log ...) can be read; use quant_oms_query for oms.sqlite.");
    let text: string;
    try {
      text = fs.readFileSync(full, "utf8");
    } catch {
      throw new QuantError(`No file ${rel} in quant-platform.`);
    }
    const start = Math.max(0, startChar);
    const part = text.slice(start, start + MAX_READ_CHARS);
    return {
      path: rel,
      modified: fs.statSync(full).mtime.toISOString(),
      text: part,
      ...(start + MAX_READ_CHARS < text.length ? { truncated: true, next_start_char: start + MAX_READ_CHARS, total_chars: text.length } : {}),
    };
  }

  /** Checks a proposed change and works out the new text, without writing anything. */
  prepareEdit(edit: QuantEdit): { full: string; rel: string; before: string | undefined; after: string } {
    const rel = String(edit.path ?? "").trim();
    if (!rel) throw new QuantError("Give the file's path, relative to the quant-platform folder.");
    const full = this.resolveInside(rel);
    if (!TEXT_EXT.has(path.extname(full).toLowerCase())) throw new QuantError("Only text files (.py, .csv, .json, .md, .txt ...) can be changed.");
    const back = path.relative(this.dir, full).split(/[\\/]/);
    if (back[0] === "live" && back[1] === "eileen-backups") throw new QuantError("Backups can't be changed.");
    const before = this.readText(full);
    let after: string;
    if (edit.edits?.length) {
      if (before === undefined) throw new QuantError(`No file ${rel} to edit.`);
      after = before;
      for (const e of edit.edits) {
        const find = String(e.find ?? "");
        if (!find) throw new QuantError("Each edit needs the exact text to find.");
        const n = after.split(find).length - 1;
        if (n !== 1) throw new QuantError(n === 0 ? `Text not found in ${rel}: "${find.slice(0, 80)}"` : `Text found ${n} times in ${rel}; give more of it so it is unique: "${find.slice(0, 80)}"`);
        after = after.replace(find, () => String(e.replace ?? ""));
      }
    } else if (typeof edit.content === "string") {
      after = edit.content;
    } else throw new QuantError("Give either the new content or a list of edits.");
    if (after.length > MAX_EDIT_CHARS) throw new QuantError("The new file is too large.");
    if (after === before) throw new QuantError("That changes nothing.");
    const oldLines = new Set((before ?? "").split(/\r?\n/));
    const newLines = new Set(after.split(/\r?\n/));
    const changed = [...[...oldLines].filter((l) => !newLines.has(l)), ...[...newLines].filter((l) => !oldLines.has(l))];
    const bad = changed.find((l) => PROTECTED.test(l));
    if (bad) {
      throw new QuantError(`Not allowed: this would change a paper/live trading line ("${bad.trim().slice(0, 80)}"). PAPER_ONLY, SEND_ORDERS and the IB host, port and account are changed only by Leo himself on the PC.`);
    }
    return { full, rel, before, after };
  }

  /** Writes an approved change, keeping the old version in live\eileen-backups. Returns the backup path. */
  applyEdit(edit: QuantEdit, stamp = new Date()): { path: string; backup?: string } {
    const { full, rel, before, after } = this.prepareEdit(edit);
    let backup: string | undefined;
    if (before !== undefined) {
      const dir = this.live("eileen-backups");
      fs.mkdirSync(dir, { recursive: true });
      const t = stamp.toISOString().replace(/[-:]/g, "").replace(/\..*/, "");
      backup = path.join(dir, `${rel.replace(/[\\/:]/g, "__")}.${t}.bak`);
      fs.copyFileSync(full, backup);
    }
    fs.mkdirSync(path.dirname(full), { recursive: true });
    const tmp = `${full}.eileen.tmp`;
    fs.writeFileSync(tmp, after, "utf8");
    fs.renameSync(tmp, full);
    return { path: rel, backup: backup && path.relative(this.dir, backup) };
  }
}
