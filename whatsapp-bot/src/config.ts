import fs from "node:fs";
import path from "node:path";
import { validateSchedules, type Schedule } from "./schedule.js";
import type { SkillsConfig } from "./skills.js";
import type { EmailAlertConfig } from "./mailbox.js";
import { GIVEUP_DEFAULTS, type GiveupConfig } from "./giveups.js";

export interface DriveRoot {
  name: string; // what staff and Claude call it, e.g. "X drive"
  path: string; // e.g. "X:\\" or "\\\\server\\share\\Trading"
}

export interface StaffMember {
  name: string;
  phone: string; // country code + number, digits only, e.g. "85291234567"
}

export interface Config {
  assistantName: string;
  triggerWords: string[];
  driveRoots: DriveRoot[];
  staff: StaffMember[];
  // Phone numbers allowed to approve changes to the drive (they get a private message and reply YES).
  approvers: string[];
  // Group names the assistant answers in. Empty means any group it has been added to.
  allowedGroups: string[];
  // When false, only people on the staff list get answers, in groups as well as private chats.
  answerAnyGroupMember: boolean;
  dataDir: string;
  logDir: string;
  model: string;
  effort: "low" | "medium" | "high" | "xhigh" | "max";
  conversationIdleHours: number;
  // Let the assistant search the internet and read public web pages.
  webSearch: boolean;
  // The assistant's mailbox. Sending needs EMAIL_APP_PASSWORD in .env and an approver's YES for every email.
  emailFrom: string;
  // Phone numbers allowed to ask about the assistant's inbox (search, read, attachments). Empty means the approvers.
  // Everyone in the chat sees the answer, so asking in a group shares the email with the group.
  emailReaders: string[];
  // Folder on the drive where email attachments are saved when asked (e.g. Apex NAV packs). Empty means
  // saving is off; reading attachments and sending them into the chat still work.
  emailAttachmentsFolder: string;
  // Tell someone (or a group) when new email arrives. Needs EMAIL_APP_PASSWORD and IMAP on.
  emailAlerts: EmailAlertConfig;
  // Cantor give-up confirmations: watch a Gmail label (push), save them to the middle-office inbox, run the trade
  // book and IB upload scripts, and upload to IB's FTP on an approver's APPROVE. Empty label turns it off.
  cantorGiveups: GiveupConfig;
  // Folder for records (attendance logs, filled forms).
  recordsFolder: string;
  // When false, adding records and saving new filled forms inside recordsFolder doesn't need an approver's YES.
  recordsNeedApproval: boolean;
  // The CDF PMS server (live portfolio page). Empty turns the pms_live tool off.
  pmsUrl: string;
  // Claude skills on this PC that the assistant may read (only the listed folders).
  skills: SkillsConfig;
  // Mark every incoming message as read (blue ticks), so the assistant's phone doesn't pile up unread chats.
  markAllRead: boolean;
  // Folder other programs on this PC drop messages into (JSON files); they're posted at once. Empty turns it off.
  outboxDir: string;
  // Where an outbox message goes when its file has no "to": a group name or a staff name.
  outboxDefaultTo: string;
  // Where Leo's private "APPROVE XXXX" / "REJECT XXXX" replies to the trading program are written. Empty turns it off.
  orderInboxDir: string;
  // Phone numbers allowed to APPROVE/REJECT trading orders (in a private chat or the outboxDefaultTo group).
  // Empty means the approvers list. Being here gives no say over the assistant's own YES approvals.
  orderApprovers: string[];
  // Leo's quant trading program (quant-platform, run_live.py) on this PC, which the assistant can look at
  // read-only: runner and IB status, settings, live strategies, daily records, OMS database, alerts.
  // Empty turns it off; a folder that doesn't exist does too.
  quantDir: string;
  // Phone numbers allowed to ask about the quant program. Empty means everyone on the staff list.
  quantReaders: string[];
  // Reports the assistant posts in a group at set times (Hong Kong time).
  schedules: Schedule[];
}

const DEFAULTS: Omit<Config, "staff" | "approvers"> = {
  assistantName: "Eileen",
  triggerWords: ["eileen"],
  driveRoots: [{ name: "X drive", path: "X:\\" }],
  allowedGroups: [],
  answerAnyGroupMember: false,
  dataDir: "data",
  logDir: "logs",
  model: "claude-opus-5-5",
  effort: "medium",
  conversationIdleHours: 4,
  webSearch: true,
  emailFrom: "",
  emailReaders: [],
  emailAttachmentsFolder: "",
  emailAlerts: { to: "", from: [], subjectContains: [], everyMinutes: 5 },
  cantorGiveups: GIVEUP_DEFAULTS,
  recordsFolder: "",
  recordsNeedApproval: true,
  pmsUrl: "http://127.0.0.1:8765",
  skills: { dir: "", include: [] },
  markAllRead: true,
  outboxDir: "",
  outboxDefaultTo: "",
  orderInboxDir: "",
  orderApprovers: [],
  quantDir: "C:\\Users\\Leo\\Documents\\GitHub\\quant-platform",
  quantReaders: [],
  schedules: [],
};

export const digitsOnly = (s: string) => s.replace(/\D/g, "");

export function loadConfig(file = "config.json"): Config {
  const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<Config>;
  const config: Config = { ...DEFAULTS, staff: [], approvers: [], ...raw };
  config.staff = config.staff.map((s) => ({ name: s.name, phone: digitsOnly(s.phone) }));
  config.approvers = config.approvers.map(digitsOnly);
  config.orderApprovers = config.orderApprovers.length ? config.orderApprovers.map(digitsOnly) : config.approvers;
  config.quantReaders = config.quantReaders.length ? config.quantReaders.map(digitsOnly) : config.staff.map((s) => s.phone);
  config.emailReaders = config.emailReaders.length ? config.emailReaders.map(digitsOnly) : config.approvers;
  config.emailAlerts = { ...DEFAULTS.emailAlerts, ...config.emailAlerts };
  config.emailAlerts.everyMinutes = Math.max(1, Number(config.emailAlerts.everyMinutes) || 5);
  config.cantorGiveups = { ...GIVEUP_DEFAULTS, ...config.cantorGiveups };
  config.cantorGiveups.checkEveryMinutes = Math.max(5, Number(config.cantorGiveups.checkEveryMinutes) || 30);
  config.triggerWords = config.triggerWords.map((w) => w.toLowerCase().replace(/^@/, ""));
  config.dataDir = path.resolve(config.dataDir);
  config.logDir = path.resolve(config.logDir);
  if (config.outboxDir) config.outboxDir = path.resolve(config.outboxDir);
  if (config.orderInboxDir) config.orderInboxDir = path.resolve(config.orderInboxDir);
  validateSchedules(config.schedules);
  if (config.driveRoots.length === 0) throw new Error("config.json: driveRoots is empty");
  return config;
}
