import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import ExcelJS from "exceljs";
import { Assistant, type Messenger } from "../src/agent.js";
import { MemoryAuditLog } from "../src/audit.js";
import type { Config } from "../src/config.js";
import { Drive, DriveError, extractText as driveText } from "../src/drive.js";
import { extractText, isAddressedToBot, stripAddress } from "../src/route.js";
import { describeTiming, dueSchedules, isDue, TaskStore, validateSchedules } from "../src/schedule.js";
import { MemoryStore } from "../src/store.js";

function tempDrive() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drive-"));
  fs.mkdirSync(path.join(root, "Trading", "NAV"), { recursive: true });
  fs.writeFileSync(path.join(root, "Trading", "NAV", "NAV pack Oct 2026.txt"), "NAV per share 123.45");
  fs.writeFileSync(path.join(root, "Trading", "notes.md"), "hello");
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "outside-"));
  fs.writeFileSync(path.join(outside, "secret.txt"), "secret");
  return { root, outside };
}

function config(root: string): Config {
  return {
    assistantName: "Eileen",
    triggerWords: ["eileen"],
    driveRoots: [{ name: "X drive", path: root }],
    staff: [
      { name: "Leo", phone: "85290000001" },
      { name: "Amy", phone: "85290000002" },
    ],
    approvers: ["85290000001"],
    allowedGroups: [],
    answerAnyGroupMember: false,
    dataDir: "data",
    logDir: "logs",
    model: "claude-opus-5-5",
    effort: "medium",
    conversationIdleHours: 4,
    webSearch: true,
    emailFrom: "eileen@example.com",
    emailReaders: ["85290000001"],
    emailAttachmentsFolder: path.join(root, "Trading", "Email"),
    emailAlerts: { to: "", from: [], subjectContains: [], everyMinutes: 5 },
    cantorGiveups: { label: "", to: "", middleOfficeDir: "", uploadDir: "", python: "python", checkEveryMinutes: 30 },
    recordsFolder: path.join(root, "Records"),
    recordsNeedApproval: true,
    pmsUrl: "",
    skills: { dir: "", include: [] },
    markAllRead: true,
    outboxDir: "",
    outboxDefaultTo: "",
    orderInboxDir: "",
    orderApprovers: [],
    quantDir: "",
    quantReaders: ["85290000001"],
    schedules: [{ name: "Morning", group: "Ops team", time: "08:30", days: ["mon", "tue", "wed", "thu", "fri"], prompt: "Summarise positions" }],
  };
}

test("drive: search, list, read", async () => {
  const { root } = tempDrive();
  const drive = new Drive([{ name: "X drive", path: root }]);
  const found = await drive.searchFiles("nav oct");
  assert.equal(found.results.length, 1);
  assert.match(found.results[0].path, /NAV pack Oct 2026\.txt$/);
  const listing = await drive.listFolder("X drive/Trading");
  assert.deepEqual(listing.entries.map((e) => e.type), ["folder", "file"]);
  const read = await drive.readFile(found.results[0].path);
  assert.equal(read.text, "NAV per share 123.45");
});

test("drive: reads Excel sheets as rows", async () => {
  const { root } = tempDrive();
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Positions");
  ws.addRow(["Ticker", "Qty"]);
  ws.addRow(["700 HK", 1000]);
  await wb.xlsx.writeFile(path.join(root, "positions.xlsx"));
  const drive = new Drive([{ name: "X drive", path: root }]);
  const read = await drive.readFile(path.join(root, "positions.xlsx"));
  assert.match(read.text, /## Sheet: Positions/);
  assert.match(read.text, /2: 700 HK,1000/);
});

test("drive: refuses paths outside the allowed folders", async () => {
  const { root, outside } = tempDrive();
  const drive = new Drive([{ name: "X drive", path: root }]);
  await assert.rejects(drive.readFile(path.join(outside, "secret.txt")), DriveError);
  await assert.rejects(drive.readFile(path.join(root, "..", path.basename(outside), "secret.txt")), DriveError);
  fs.symlinkSync(outside, path.join(root, "link"));
  await assert.rejects(drive.readFile(path.join(root, "link", "secret.txt")), DriveError);
  await assert.rejects(drive.writeTextFile(path.join(outside, "x.txt"), "x", false), DriveError);
});

test("drive: write operations", async () => {
  const { root } = tempDrive();
  const drive = new Drive([{ name: "X drive", path: root }]);
  await drive.createFolder(path.join(root, "Reports"));
  await drive.writeTextFile(path.join(root, "Reports", "a.csv"), "x,y", false);
  await assert.rejects(drive.writeTextFile(path.join(root, "Reports", "a.csv"), "x,y", false));
  await assert.rejects(drive.writeTextFile(path.join(root, "Reports", "a.exe"), "x", false), DriveError);
  await drive.copyFile(path.join(root, "Reports", "a.csv"), path.join(root, "Reports", "b.csv"));
  await drive.moveFile(path.join(root, "Reports", "b.csv"), path.join(root, "Reports", "c.csv"));
  assert.deepEqual(fs.readdirSync(path.join(root, "Reports")).sort(), ["a.csv", "c.csv"]);
});

test("routing: mentions, replies and trigger words", () => {
  const cfg = config("/x");
  const bot = { ids: ["85299999999:3@s.whatsapp.net", "123456789@lid"] };
  const mention = extractText({ extendedTextMessage: { text: "@123456789 where is the NAV pack?", contextInfo: { mentionedJid: ["123456789@lid"] } } });
  assert.ok(isAddressedToBot(mention, bot, cfg));
  assert.equal(stripAddress(mention.text, bot, cfg), "where is the NAV pack?");
  const byName = extractText({ conversation: "Eileen, find the Oct NAV" });
  assert.ok(isAddressedToBot(byName, bot, cfg));
  assert.equal(stripAddress(byName.text, bot, cfg), "find the Oct NAV");
  const reply = extractText({
    extendedTextMessage: { text: "and September?", contextInfo: { participant: "85299999999@s.whatsapp.net", quotedMessage: { conversation: "Oct NAV is 123" } } },
  });
  assert.ok(isAddressedToBot(reply, bot, cfg));
  assert.equal(reply.quotedText, "Oct NAV is 123");
  assert.ok(!isAddressedToBot(extractText({ conversation: "lunch at 1?" }), bot, cfg));
  assert.ok(!isAddressedToBot(extractText({ conversation: "eileenx test" }), bot, cfg));
});

// Fake Claude: returns scripted responses and records the messages it was sent.
function fakeClaude(responses: { content: any[]; stop_reason: string }[]) {
  const requests: any[] = [];
  return {
    requests,
    client: {
      beta: {
        messages: {
          create: async (params: any) => {
            requests.push(structuredClone(params.messages));
            const next = responses.shift();
            if (!next) throw new Error("no more scripted responses");
            return { ...next, stop_details: null };
          },
        },
      },
    } as any,
  };
}

function fakeMessenger() {
  const sent: { chatId: string; text?: string; file?: string }[] = [];
  const messenger: Messenger = {
    async sendText(chatId, text) {
      sent.push({ chatId, text });
    },
    async sendFile(chatId, file) {
      sent.push({ chatId, file });
    },
  };
  return { sent, messenger };
}

const incoming = (text: string, sender = "Amy", phone = "85290000002") => ({
  chatId: "group1@g.us", chatName: "Ops team", isGroup: true, senderName: sender, senderPhone: phone, text,
});

test("agent: searches the drive and answers", async () => {
  const { root } = tempDrive();
  const { client, requests } = fakeClaude([
    { content: [{ type: "tool_use", id: "t1", name: "search_files", input: { query: "nav oct" } }], stop_reason: "tool_use" },
    { content: [{ type: "text", text: "NAV per share is 123.45 (NAV pack Oct 2026.txt)." }], stop_reason: "end_turn" },
  ]);
  const store = new MemoryStore();
  const audit = new MemoryAuditLog();
  const { messenger } = fakeMessenger();
  const a = new Assistant(config(root), new Drive([{ name: "X drive", path: root }]), store, audit, messenger, client);
  const reply = await a.handle(incoming("what's the Oct NAV?"));
  assert.match(reply, /123\.45/);
  const toolResult = requests[1].at(-1).content[0];
  assert.equal(toolResult.tool_use_id, "t1");
  assert.match(toolResult.content, /NAV pack Oct 2026/);
  assert.deepEqual(store.load("group1@g.us")!.messages.map((m) => m.role), ["user", "assistant", "user", "assistant"]);
  assert.ok(audit.entries.some((e) => e.event === "tool_call"));
});

test("agent: changes wait for the approver's YES", async () => {
  const { root } = tempDrive();
  const { client } = fakeClaude([
    { content: [{ type: "tool_use", id: "t1", name: "create_folder", input: { folder: path.join(root, "Reports") } }], stop_reason: "tool_use" },
    { content: [{ type: "text", text: "I've asked Leo to approve it." }], stop_reason: "end_turn" },
  ]);
  const { sent, messenger } = fakeMessenger();
  const a = new Assistant(config(root), new Drive([{ name: "X drive", path: root }]), new MemoryStore(), new MemoryAuditLog(), messenger, client);
  await a.handle(incoming("make a Reports folder"));
  assert.ok(!fs.existsSync(path.join(root, "Reports")));
  const request = sent.find((s) => s.chatId === "85290000001@s.whatsapp.net")!;
  const code = request.text!.match(/YES (\d{4})/)![1];

  assert.equal(await a.handleApproval("85290000002", "Amy", `YES ${code}`), undefined); // not an approver
  assert.ok(!fs.existsSync(path.join(root, "Reports")));
  assert.match((await a.handleApproval("85290000001", "Leo", `YES ${code}`))!, /Approved/);
  assert.ok(fs.existsSync(path.join(root, "Reports")));
  assert.match(sent.at(-1)!.text!, /Done, approved by Leo/);
  assert.equal(sent.at(-1)!.chatId, "group1@g.us");
});

test("agent: NO rejects, and plain chat isn't taken as approval", async () => {
  const { root } = tempDrive();
  const { client } = fakeClaude([
    { content: [{ type: "tool_use", id: "t1", name: "write_text_file", input: { path: path.join(root, "a.txt"), content: "hi" } }], stop_reason: "tool_use" },
    { content: [{ type: "text", text: "Waiting for approval." }], stop_reason: "end_turn" },
  ]);
  const { sent, messenger } = fakeMessenger();
  const a = new Assistant(config(root), new Drive([{ name: "X drive", path: root }]), new MemoryStore(), new MemoryAuditLog(), messenger, client);
  await a.handle(incoming("save a note"));
  assert.equal(await a.handleApproval("85290000001", "Leo", "what's on today?"), undefined);
  assert.match((await a.handleApproval("85290000001", "Leo", "no"))!, /Rejected/);
  assert.ok(!fs.existsSync(path.join(root, "a.txt")));
  assert.match(sent.at(-1)!.text!, /didn't approve/);
});

test("agent: API error leaves stored history untouched", async () => {
  const { root } = tempDrive();
  const { client } = fakeClaude([]);
  const store = new MemoryStore();
  const { messenger } = fakeMessenger();
  const a = new Assistant(config(root), new Drive([{ name: "X drive", path: root }]), store, new MemoryAuditLog(), messenger, client);
  const reply = await a.handle(incoming("hello"));
  assert.match(reply, /couldn't reach/);
  assert.equal(store.load("group1@g.us"), undefined);
});

// 2026-11-09 is a Monday. 00:30 UTC = 08:30 HKT.
const hk = (date: string, time: string) => new Date(`${date}T${time}:00+08:00`);

test("schedule: due times, days, catch-up and once a day", () => {
  const s = [{ name: "Morning", group: "Ops", time: "08:30", days: ["mon", "tue", "wed", "thu", "fri"], prompt: "x" }];
  assert.equal(dueSchedules(s, hk("2026-11-09", "08:29"), {}).length, 0);
  assert.equal(dueSchedules(s, hk("2026-11-09", "08:30"), {}).length, 1);
  assert.equal(dueSchedules(s, hk("2026-11-09", "10:00"), {}).length, 1); // PC was asleep, catches up
  assert.equal(dueSchedules(s, hk("2026-11-09", "10:31"), {}).length, 0); // too late
  assert.equal(dueSchedules(s, hk("2026-11-09", "09:00"), { "config:Morning": "2026-11-09" }).length, 0);
  assert.equal(dueSchedules(s, hk("2026-11-08", "08:30"), {}).length, 0); // Sunday
  assert.ok(isDue({ time: "23:59", date: "2026-11-09" }, hk("2026-11-09", "23:59")));
  assert.ok(!isDue({ time: "09:00", date: "2026-11-10" }, hk("2026-11-09", "09:00")));
  assert.equal(describeTiming({ time: "08:30", days: ["fri", "mon", "tue", "wed", "thu"] }), "every weekday at 08:30");
  assert.throws(() => validateSchedules([{ name: "a", group: "g", time: "8:30", prompt: "x" }]), /HH:MM/);
  assert.throws(() => validateSchedules([{ name: "a", group: "g", time: "08:30", days: ["monday"], prompt: "x" }]), /unknown day/);
});

test("agent: members can schedule, list and cancel tasks", async () => {
  const { root } = tempDrive();
  const tasks = new TaskStore();
  const { client, requests } = fakeClaude([
    { content: [{ type: "tool_use", id: "t1", name: "schedule_task", input: { name: "Positions", instruction: "Summarise X:\\Trading positions", time: "08:30", days: ["mon", "tue", "wed", "thu", "fri"] } }], stop_reason: "tool_use" },
    { content: [{ type: "text", text: "Scheduled." }], stop_reason: "end_turn" },
  ]);
  const { messenger } = fakeMessenger();
  const a = new Assistant(config(root), new Drive([{ name: "X drive", path: root }]), new MemoryStore(), new MemoryAuditLog(), messenger, client, tasks);
  await a.handle(incoming("every weekday 8:30 summarise positions"));
  assert.equal(tasks.forChat("group1@g.us").length, 1);
  const task = tasks.tasks[0];
  assert.match(requests[1].at(-1).content[0].content, /every weekday at 08:30/);
  assert.equal(task.createdByPhone, "85290000002");

  // Someone else can't cancel it; the approver can.
  const { client: c2, requests: r2 } = fakeClaude([
    { content: [{ type: "tool_use", id: "t2", name: "cancel_scheduled_task", input: { code: task.id } }], stop_reason: "tool_use" },
    { content: [{ type: "text", text: "No." }], stop_reason: "end_turn" },
    { content: [{ type: "tool_use", id: "t3", name: "list_scheduled_tasks", input: {} }], stop_reason: "tool_use" },
    { content: [{ type: "text", text: "List." }], stop_reason: "end_turn" },
    { content: [{ type: "tool_use", id: "t4", name: "cancel_scheduled_task", input: { code: task.id } }], stop_reason: "tool_use" },
    { content: [{ type: "text", text: "Cancelled." }], stop_reason: "end_turn" },
  ]);
  const b = new Assistant(config(root), new Drive([{ name: "X drive", path: root }]), new MemoryStore(), new MemoryAuditLog(), messenger, c2, tasks);
  await b.handle(incoming("cancel it", "Bob", "85290000009"));
  assert.equal(r2[1].at(-1).content[0].is_error, true);
  await b.handle(incoming("what's scheduled?", "Bob", "85290000009"));
  const listed = JSON.parse(r2[3].at(-1).content[0].content);
  assert.equal(listed.tasks[0].code, task.id);
  assert.equal(listed.fromConfig[0].name, "Morning");
  await b.handle(incoming("cancel it", "Leo", "85290000001"));
  assert.equal(tasks.tasks.length, 0);
});

test("agent: a scheduled run can't create more tasks", async () => {
  const { root } = tempDrive();
  const tasks = new TaskStore();
  const { client, requests } = fakeClaude([
    { content: [{ type: "tool_use", id: "t1", name: "schedule_task", input: { name: "Loop", instruction: "x", time: "09:00" } }], stop_reason: "tool_use" },
    { content: [{ type: "text", text: "Report." }], stop_reason: "end_turn" },
  ]);
  const { messenger } = fakeMessenger();
  const a = new Assistant(config(root), new Drive([{ name: "X drive", path: root }]), new MemoryStore(), new MemoryAuditLog(), messenger, client, tasks);
  await a.handle({ ...incoming("Summarise positions"), scheduled: { id: "T1234", name: "Morning", createdBy: "Amy" } });
  assert.match(requests[0].at(-1).content, /Scheduled task "Morning"/);
  assert.equal(requests[1].at(-1).content[0].is_error, true);
  assert.equal(tasks.tasks.length, 0);
});

test("schedule: task store saves to disk and survives a restart", () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "tasks-")), "schedules.json");
  const s = new TaskStore(file);
  const t = s.add({ name: "Once", chatId: "c", chatName: "C", time: "09:00", date: "2026-11-09", prompt: "x", createdBy: "Amy", createdByPhone: "1" });
  assert.equal(s.due(hk("2026-11-09", "09:01"))[0].id, t.id);
  s.markRun(t.id, "2026-11-09");
  const again = new TaskStore(file);
  assert.equal(again.due(hk("2026-11-09", "09:02")).length, 0);
  assert.equal(again.expired(hk("2026-11-10", "09:00")).length, 1);
});

test("agent: a rejected saved conversation restarts and retries", async () => {
  const { root } = tempDrive();
  const store = new MemoryStore();
  store.save("group1@g.us", { messages: [{ role: "user", content: "old" }, { role: "assistant", content: [{ type: "text", text: "old reply" }] }], updated: Date.now() });
  let calls = 0;
  const client: any = { beta: { messages: { create: async (p: any) => {
    calls++;
    if (p.messages.length > 1) throw Object.assign(new Error("400 Invalid `signature` in `thinking` block"), { status: 400 });
    return { content: [{ type: "text", text: "Hi!" }], stop_reason: "end_turn", stop_details: null };
  } } } };
  const { messenger } = fakeMessenger();
  const a = new Assistant(config(root), new Drive([{ name: "X drive", path: root }]), store, new MemoryAuditLog(), messenger, client);
  assert.equal(await a.handle(incoming("hi")), "Hi!");
  assert.equal(calls, 2);
  assert.equal(store.load("group1@g.us")!.messages.length, 2);
});

test("agent: a paused web search turn is continued", async () => {
  const { root } = tempDrive();
  const { client, requests } = fakeClaude([
    { content: [{ type: "server_tool_use", id: "s1", name: "web_search", input: { query: "HSI close" } }], stop_reason: "pause_turn" },
    { content: [{ type: "text", text: "The HSI closed at 26,000 (source: HKEX)." }], stop_reason: "end_turn" },
  ]);
  const { messenger } = fakeMessenger();
  const a = new Assistant(config(root), new Drive([{ name: "X drive", path: root }]), new MemoryStore(), new MemoryAuditLog(), messenger, client);
  assert.match(await a.handle(incoming("where did the HSI close?")), /26,000/);
  assert.equal(requests[1].at(-1).role, "assistant");
});

test("drive: add records to csv and xlsx", async () => {
  const { root } = tempDrive();
  const drive = new Drive([{ name: "X drive", path: root }]);
  fs.mkdirSync(path.join(root, "Records"));
  const csv = path.join(root, "Records", "cpt.csv");
  await drive.addRecord(csv, { Name: "Leo", Course: "AML, 2026", Hours: "3" });
  await drive.addRecord(csv, { name: "Amy", course: "Ethics", hours: "2" });
  assert.equal(fs.readFileSync(csv, "utf8"), 'Name,Course,Hours\r\nLeo,"AML, 2026",3\r\nAmy,Ethics,2\r\n');
  await assert.rejects(drive.addRecord(csv, { Provider: "HKSI" }), /no column "Provider"/);

  const xlsx = path.join(root, "Records", "cpt.xlsx");
  await drive.addRecord(xlsx, { Name: "Leo", Hours: "3" });
  await drive.addRecord(xlsx, { Name: "Amy", Provider: "HKSI" });
  const text = await driveText(xlsx, fs.readFileSync(xlsx));
  assert.match(text, /1: Name,Hours,Provider/);
  assert.match(text, /3: Amy,,HKSI/);
  await assert.rejects(drive.addRecord(path.join(outsideDir(), "x.csv"), { a: "1" }), DriveError);
});

function outsideDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "outside-"));
}

async function makeDocx(file: string, paragraphsXml: string) {
  const JSZip = (await import("jszip")).default;
  const zip = new JSZip();
  zip.file("[Content_Types].xml", '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
  zip.file("_rels/.rels", '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
  zip.file("word/document.xml", `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paragraphsXml}</w:body></w:document>`);
  fs.writeFileSync(file, await zip.generateAsync({ type: "nodebuffer" }));
}

test("drive: fill a Word form into a new copy, even when Word split the text", async () => {
  const { root } = tempDrive();
  const drive = new Drive([{ name: "X drive", path: root }]);
  const form = path.join(root, "form.docx");
  await makeDocx(form, '<w:p><w:r><w:t>Name: </w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t>____</w:t></w:r></w:p><w:p><w:r><w:t>Date: {{da</w:t></w:r><w:r><w:t>te}}</w:t></w:r></w:p><w:p><w:r><w:t>Unchanged &amp; kept</w:t></w:r></w:p>');
  const out = path.join(root, "filled.docx");
  const r = await drive.fillWordTemplate(form, out, [
    { find: "Name: ____", replace: "Name: Leo & Co" },
    { find: "{{date}}", replace: "7 Nov 2026" },
    { find: "Signature", replace: "x" },
  ]);
  assert.deepEqual(r.missing, ["Signature"]);
  const text = await driveText(out, fs.readFileSync(out));
  assert.match(text, /Name: Leo & Co/);
  assert.match(text, /Date: 7 Nov 2026/);
  assert.match(text, /Unchanged & kept/);
  assert.match(await driveText(form, fs.readFileSync(form)), /Name: ____/); // original untouched
  await assert.rejects(drive.fillWordTemplate(form, out, []), /already exists/);
});

test("agent: email waits for YES, then is sent", async () => {
  const { root } = tempDrive();
  const { client } = fakeClaude([
    { content: [{ type: "tool_use", id: "t1", name: "send_email", input: { to: ["ops@example.com"], subject: "NAV", body: "Hi,\nNAV attached.\nEileen", attachments: [path.join(root, "Trading", "notes.md")] } }], stop_reason: "tool_use" },
    { content: [{ type: "text", text: "Waiting for Leo." }], stop_reason: "end_turn" },
  ]);
  const { sent, messenger } = fakeMessenger();
  const emails: any[] = [];
  const mailer = { from: "eileen@example.com", async send(e: any) { emails.push(e); return "id1"; } };
  const a = new Assistant(config(root), new Drive([{ name: "X drive", path: root }]), new MemoryStore(), new MemoryAuditLog(), messenger, client, undefined, mailer);
  await a.handle(incoming("email ops the NAV"));
  assert.equal(emails.length, 0);
  const request = sent.find((s) => s.chatId === "85290000001@s.whatsapp.net")!;
  assert.match(request.text!, /To: ops@example.com[\s\S]*NAV attached/);
  const code = request.text!.match(/YES (\d{4})/)![1];
  assert.match((await a.handleApproval("85290000001", "Leo", `YES ${code}`))!, /sent to ops@example.com/);
  assert.equal(emails[0].attachments[0].filename, "notes.md");
});

test("agent: records folder can skip approval when configured", async () => {
  const { root } = tempDrive();
  fs.mkdirSync(path.join(root, "Records"));
  const cfg = { ...config(root), recordsNeedApproval: false };
  const { client } = fakeClaude([
    { content: [{ type: "tool_use", id: "t1", name: "add_record", input: { path: path.join(root, "Records", "cpt.csv"), values: { Name: "Amy" } } }], stop_reason: "tool_use" },
    { content: [{ type: "tool_use", id: "t2", name: "add_record", input: { path: path.join(root, "Trading", "other.csv"), values: { Name: "Amy" } } }], stop_reason: "tool_use" },
    { content: [{ type: "text", text: "Recorded." }], stop_reason: "end_turn" },
  ]);
  const { sent, messenger } = fakeMessenger();
  const a = new Assistant(cfg, new Drive([{ name: "X drive", path: root }]), new MemoryStore(), new MemoryAuditLog(), messenger, client);
  await a.handle(incoming("log my CPT"));
  assert.ok(fs.existsSync(path.join(root, "Records", "cpt.csv")));
  assert.ok(!fs.existsSync(path.join(root, "Trading", "other.csv"))); // outside the records folder: waits for YES
  assert.equal(sent.filter((s) => s.chatId === "85290000001@s.whatsapp.net").length, 1);
});

test("agent: post to another group — straight away for the approver, YES for others", async () => {
  const { root } = tempDrive();
  const script = () => fakeClaude([
    { content: [{ type: "tool_use", id: "t1", name: "post_to_group", input: { group: "east eagle am inv", text: "P&L posted" } }], stop_reason: "tool_use" },
    { content: [{ type: "text", text: "OK." }], stop_reason: "end_turn" },
  ]);
  const { sent, messenger } = fakeMessenger();
  messenger.findGroup = async (name) => (name.toLowerCase() === "east eagle am inv" ? { id: "inv@g.us", name: "East Eagle AM Inv" } : undefined);

  const leo = new Assistant(config(root), new Drive([{ name: "X drive", path: root }]), new MemoryStore(), new MemoryAuditLog(), messenger, script().client);
  await leo.handle({ ...incoming("post it", "Leo", "85290000001"), chatId: "leo@s.whatsapp.net", isGroup: false });
  assert.deepEqual(sent.filter((s) => s.chatId === "inv@g.us").map((s) => s.text), ["P&L posted"]);

  const amy = new Assistant(config(root), new Drive([{ name: "X drive", path: root }]), new MemoryStore(), new MemoryAuditLog(), messenger, script().client);
  await amy.handle(incoming("post it"));
  assert.equal(sent.filter((s) => s.chatId === "inv@g.us").length, 1); // not yet
  const request = sent.find((s) => s.chatId === "85290000001@s.whatsapp.net")!;
  assert.match(request.text!, /Post in WhatsApp group "East Eagle AM Inv"/);
  const code = request.text!.match(/YES (\d{4})/)![1];
  await amy.handleApproval("85290000001", "Leo", `YES ${code}`);
  assert.equal(sent.filter((s) => s.chatId === "inv@g.us").length, 2);
});

test("pms: compact live portfolio, largest P&L first, lines for a named group", async () => {
  const { Pms } = await import("../src/pms.js");
  const body = {
    as_of: "2026-11-08T11:02:00+08:00", nav: 23944653.69,
    pnl_cutoff: { date: "2026-11-06", local: "05:00 HKT" },
    totals: { pnl_us: -81825.013, delta_usd: 5712772.8, extra: { nested: 1 } },
    groups: [
      { name: "BRK B", pnl_us: 22478.67, rows: [{ symbol: "BRK B", pnl_us: 22478.67 }] },
      { label: "RTY options", pnl_us: -29629.03, rows: [{ symbol: "RTY 2675 P", pnl_us: -26250 }] },
    ],
  };
  const urls: string[] = [];
  const fakeFetch = (async (url: string) => { urls.push(url); return new Response(JSON.stringify(body)); }) as unknown as typeof fetch;
  const pms = new Pms("http://127.0.0.1:8765/", fakeFetch);
  const p = (await pms.portfolio("rty")) as any;
  assert.equal(urls[0], "http://127.0.0.1:8765/api/portfolio");
  assert.equal(p.totals.pnl_us, -81825.01);
  assert.equal(p.totals.extra, undefined);
  assert.deepEqual(p.groups.map((g: any) => g.name), ["RTY options", "BRK B"]);
  assert.equal(p.groups[0].rows[0].pnl_us, -26250);
  assert.equal(p.groups[1].rows, undefined);
  const bad = new Pms("http://x", (async () => new Response("no", { status: 403 })) as unknown as typeof fetch);
  await assert.rejects(bad.portfolio(), /403/);
});

test("skills: only listed skills, read SKILL.md and reference files, stay inside the folder", async () => {
  const { Skills } = await import("../src/skills.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skills-"));
  for (const name of ["cdf-pms", "personal-stuff"]) {
    fs.mkdirSync(path.join(dir, name, "references"), { recursive: true });
    fs.writeFileSync(path.join(dir, name, "SKILL.md"), `---\nname: ${name}\ndescription: About ${name}\n---\n# ${name}\nBody`);
    fs.writeFileSync(path.join(dir, name, "references", "records.md"), "a = HK close, b = US close");
  }
  const skills = new Skills({ dir, include: ["CDF-PMS"] });
  assert.deepEqual(skills.list.map((s) => s.name), ["cdf-pms"]);
  assert.match(skills.describe(), /cdf-pms: About cdf-pms/);
  const main = skills.read("cdf-pms");
  assert.match(main.text, /# cdf-pms/);
  assert.deepEqual(main.files, ["references/records.md"]);
  assert.match(skills.read("cdf-pms", "references/records.md").text, /US close/);
  assert.throws(() => skills.read("personal-stuff"), /No skill/);
  assert.throws(() => skills.read("cdf-pms", "../personal-stuff/SKILL.md"), /outside/);
});

// ---------- outbox ----------
import { Outbox } from "../src/outbox.js";

function outboxSetup(opts: { failSend?: boolean; defaultTo?: string } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "outbox-"));
  const sent: { chatId: string; text: string }[] = [];
  const audit = new MemoryAuditLog();
  const state = { failSend: opts.failSend ?? false };
  const outbox = new Outbox(dir, {
    async resolve(to) {
      if (to.toLowerCase() === "leo") return { chatId: "85290000001@s.whatsapp.net", name: "Leo" };
      if (to.toLowerCase() === "cdf trading") return { chatId: "123@g.us", name: "CDF Trading" };
      return undefined;
    },
    async sendText(chatId, text) {
      if (state.failSend) throw new Error("not connected");
      sent.push({ chatId, text });
    },
    fallbackChatId: "85290000001@s.whatsapp.net",
    defaultTo: opts.defaultTo,
    audit,
  });
  const drop = (name: string, body: unknown) =>
    fs.writeFileSync(path.join(dir, name), typeof body === "string" ? body : JSON.stringify(body));
  return { dir, sent, audit, outbox, drop, state };
}

const msg = (to: string, text = "AAPL hit stop") => ({ id: "1", time: "2026-11-15T10:00:00+08:00", source: "trader", to, level: "alert", text });

test("outbox posts to Leo and to groups, then moves files to sent", async () => {
  const { dir, sent, outbox, drop } = outboxSetup();
  drop("a.json", msg("Leo"));
  drop("b.json", msg("CDF Trading", "Filled 100 TSLA"));
  drop("c.json.tmp", msg("Leo", "not yet"));
  await outbox.check();
  assert.deepEqual(sent, [
    { chatId: "85290000001@s.whatsapp.net", text: "AAPL hit stop" },
    { chatId: "123@g.us", text: "Filled 100 TSLA" },
  ]);
  assert.deepEqual(fs.readdirSync(path.join(dir, "sent")).sort(), ["a.json", "b.json"]);
  assert.ok(fs.existsSync(path.join(dir, "c.json.tmp")));
  await outbox.check();
  assert.equal(sent.length, 2, "nothing is posted twice");
});

test("outbox sends an unknown recipient's message to Leo with the reason", async () => {
  const { dir, sent, outbox, drop } = outboxSetup();
  drop("x.json", msg("Nobody Group"));
  await outbox.check();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].chatId, "85290000001@s.whatsapp.net");
  assert.match(sent[0].text, /Nobody Group/);
  assert.match(sent[0].text, /AAPL hit stop/);
  assert.ok(fs.existsSync(path.join(dir, "sent", "x.json")));
});

test("outbox moves broken files to failed and tells Leo", async () => {
  const { dir, sent, outbox, drop } = outboxSetup();
  drop("bad.json", "{not json");
  drop("empty.json", { to: "Leo" });
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(path.join(dir, "bad.json"), old, old);
  await outbox.check();
  assert.deepEqual(fs.readdirSync(path.join(dir, "failed")).sort(), ["bad.json", "empty.json"]);
  assert.equal(sent.length, 2);
  assert.ok(sent.every((s) => s.chatId === "85290000001@s.whatsapp.net"));
});

test("outbox waits for a file that may still be being written", async () => {
  const { dir, sent, outbox, drop } = outboxSetup();
  drop("half.json", "{\"to\": \"Leo\"");
  await outbox.check();
  assert.equal(sent.length, 0);
  assert.ok(fs.existsSync(path.join(dir, "half.json")));
});

test("outbox isn't stalled by a WhatsApp call that never answers", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "outbox-"));
  const sent: string[] = [];
  const audit = new MemoryAuditLog();
  let hang = true;
  const outbox = new Outbox(dir, {
    async resolve() { return { chatId: "1@s.whatsapp.net", name: "Leo" }; },
    sendText(_chatId, text) {
      if (hang) return new Promise<void>(() => {});
      sent.push(text);
      return Promise.resolve();
    },
    fallbackChatId: "1@s.whatsapp.net",
    audit,
    callTimeoutMs: 50,
  });
  fs.writeFileSync(path.join(dir, "a.json"), JSON.stringify(msg("Leo", "first")));
  await outbox.check();
  assert.ok(audit.entries.some((e) => e.event === "outbox_send_error" && /didn't answer/.test(String(e.error))));
  assert.ok(fs.existsSync(path.join(dir, "a.json")), "kept for a retry");
  hang = false;
  await outbox.check();
  assert.deepEqual(sent, ["first"]);
  assert.ok(fs.existsSync(path.join(dir, "sent", "a.json")));
});

test("outbox keeps the file and retries when WhatsApp is down", async () => {
  const { dir, sent, outbox, drop, state } = outboxSetup({ failSend: true });
  drop("a.json", msg("Leo"));
  await outbox.check();
  assert.ok(fs.existsSync(path.join(dir, "a.json")));
  state.failSend = false;
  await outbox.check();
  assert.equal(sent.length, 1);
  assert.ok(fs.existsSync(path.join(dir, "sent", "a.json")));
});

test("outbox doesn't overwrite an earlier file with the same name in sent", async () => {
  const { dir, outbox, drop } = outboxSetup();
  drop("a.json", msg("Leo"));
  await outbox.check();
  drop("a.json", msg("Leo", "second"));
  await outbox.check();
  assert.equal(fs.readdirSync(path.join(dir, "sent")).length, 2);
});

test("outbox sends a message without \"to\" to the default group", async () => {
  const { sent, outbox, drop } = outboxSetup({ defaultTo: "CDF Trading" });
  const { to: _to, ...noTo } = msg("ignored");
  drop("a.json", noTo);
  drop("b.json", msg("Leo", "private"));
  await outbox.check();
  assert.deepEqual(sent, [
    { chatId: "123@g.us", text: "AAPL hit stop" },
    { chatId: "85290000001@s.whatsapp.net", text: "private" },
  ]);
});

// ---------- order approvals inbox ----------
import { isApprovalRequest, OrderBook, parseOrderDecision, writeOrderDecision } from "../src/inbox.js";

test("order decisions are read only from APPROVE/REJECT plus a 4-character code", () => {
  assert.deepEqual(parseOrderDecision("APPROVE AB12"), { id: "AB12", decision: "approve" });
  assert.deepEqual(parseOrderDecision(" reject x9z1 "), { id: "X9Z1", decision: "reject" });
  assert.equal(parseOrderDecision("approve AB123"), undefined);
  assert.equal(parseOrderDecision("please approve AB12"), undefined);
  assert.equal(parseOrderDecision("YES 1234"), undefined);
  assert.equal(parseOrderDecision("APPROVE"), undefined);
});

test("order decisions are written as JSON with no .tmp left behind", () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "inbox-")), "quant-platform");
  const file = writeOrderDecision(dir, { id: "AB12", decision: "approve", from: "Leo", time: "2026-11-16T05:50:00+08:00" });
  assert.deepEqual(fs.readdirSync(dir), [path.basename(file)]);
  assert.ok(file.endsWith(".json"));
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { id: "AB12", decision: "approve", from: "Leo", time: "2026-11-16T05:50:00+08:00" });
});

test("the first decision on an order code wins, even after a restart", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "orders-"));
  const dir = path.join(base, "inbox");
  const state = path.join(base, "data", "orders.json");
  const now = new Date().toISOString();
  const book = new OrderBook(dir, state);
  assert.equal(book.decide({ id: "AB12", decision: "approve", from: "Gary", time: now }).status, "written");
  const again = new OrderBook(dir, state).decide({ id: "AB12", decision: "reject", from: "Leo", time: now });
  assert.equal(again.status, "already");
  assert.equal(again.status === "already" && again.earlier.from, "Gary");
  assert.equal(fs.readdirSync(dir).length, 1);
});

test("order approval requests are recognised", () => {
  assert.ok(isApprovalRequest("OMS APPROVAL NEEDED AB12: BUY 100 AAPL"));
  assert.ok(!isApprovalRequest("Filled 100 AAPL"));
});

test("outbox also posts to extra chats, without repeating them on a retry", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "outbox-"));
  const sent: string[] = [];
  let fail = true;
  const outbox = new Outbox(dir, {
    async resolve(to) {
      return { leo: "1@s.whatsapp.net", "quant group": "2@g.us" }[to.toLowerCase()] ? { chatId: { leo: "1@s.whatsapp.net", "quant group": "2@g.us" }[to.toLowerCase()]!, name: to } : undefined;
    },
    async sendText(chatId) {
      if (chatId === "2@g.us" && fail) throw new Error("down");
      sent.push(chatId);
    },
    fallbackChatId: "1@s.whatsapp.net",
    defaultTo: "Quant group",
    alsoTo: (m) => (isApprovalRequest(m.text) ? ["Leo", "Quant group"] : []),
    audit: new MemoryAuditLog(),
  });
  fs.writeFileSync(path.join(dir, "a.json"), JSON.stringify({ to: "Leo", text: "OMS APPROVAL NEEDED AB12" }));
  await outbox.check();
  fail = false;
  await outbox.check();
  assert.deepEqual(sent, ["1@s.whatsapp.net", "2@g.us"]);
  assert.ok(fs.existsSync(path.join(dir, "sent", "a.json")));
});

// Fake mailbox for the email-reading tools.
function fakeMail() {
  const calls: any[] = [];
  const mail = {
    address: "eileen@example.com",
    async search(s: any) {
      calls.push(["search", s]);
      return [{ uid: 42, folder: "inbox", date: "2026-11-20T02:00:00.000Z", from: "Apex <nav@apexgroup.com>", to: "eileen@example.com", subject: "CDF NAV pack Oct 2026", unread: true, attachments: ["NAV pack.csv"] }];
    },
    async read(uid: number) {
      calls.push(["read", uid]);
      return { uid, folder: "inbox", date: "", from: "Apex", to: "", cc: "", subject: "CDF NAV pack Oct 2026", unread: true, text: "Please find attached.", totalChars: 21, attachments: [{ index: 0, name: "NAV pack.csv", type: "text/csv", size: 20 }] };
    },
    async attachment(uid: number, index: number) {
      calls.push(["attachment", uid, index]);
      return { name: "NAV pack.csv", type: "text/csv", data: Buffer.from("Class,NAV\nA,123.45\n") };
    },
    async newMail() {
      return { state: {}, messages: [] };
    },
  };
  return { mail: mail as any, calls };
}

test("agent: inbox tools are only offered when the mailbox is set up", async () => {
  const { root } = tempDrive();
  const run = async (withMail: boolean) => {
    const { client, requests } = fakeClaude([{ content: [{ type: "text", text: "Hi" }], stop_reason: "end_turn" }]);
    const tools: string[] = [];
    client.beta.messages.create = ((orig) => async (p: any) => { tools.push(...p.tools.map((t: any) => t.name)); return orig(p); })(client.beta.messages.create);
    const a = new Assistant(config(root), new Drive([{ name: "X drive", path: root }]), new MemoryStore(), new MemoryAuditLog(), fakeMessenger().messenger, client,
      undefined, undefined, undefined, undefined, withMail ? fakeMail().mail : undefined);
    await a.handle(incoming("hi"));
    void requests;
    return tools;
  };
  assert.ok(!(await run(false)).includes("search_email"));
  assert.ok((await run(true)).includes("read_email"));
});

test("agent: Leo can search and read the inbox and its attachments; others are refused", async () => {
  const { root } = tempDrive();
  const script = () => fakeClaude([
    { content: [{ type: "tool_use", id: "t1", name: "search_email", input: { query: "from:apexgroup.com has:attachment" } }], stop_reason: "tool_use" },
    { content: [{ type: "tool_use", id: "t2", name: "read_email", input: { uid: 42 } }], stop_reason: "tool_use" },
    { content: [{ type: "tool_use", id: "t3", name: "email_attachment", input: { uid: 42, attachment: 0, action: "read" } }], stop_reason: "tool_use" },
    { content: [{ type: "text", text: "NAV A is 123.45." }], stop_reason: "end_turn" },
  ]);
  const leoScript = script();
  const { mail, calls } = fakeMail();
  const a = new Assistant(config(root), new Drive([{ name: "X drive", path: root }]), new MemoryStore(), new MemoryAuditLog(), fakeMessenger().messenger, leoScript.client,
    undefined, undefined, undefined, undefined, mail);
  await a.handle({ ...incoming("check Apex email", "Leo", "85290000001"), chatId: "leo@s.whatsapp.net", isGroup: false });
  const results = leoScript.requests.slice(1).map((r: any) => r.at(-1).content[0]);
  assert.match(results[0].content, /CDF NAV pack Oct 2026/);
  assert.equal(calls[0][1].query, "from:apexgroup.com has:attachment");
  assert.match(results[1].content, /Please find attached/);
  assert.match(results[2].content, /A,123\.45/);

  const amyScript = script();
  const amyMail = fakeMail();
  const audit = new MemoryAuditLog();
  const b = new Assistant(config(root), new Drive([{ name: "X drive", path: root }]), new MemoryStore(), audit, fakeMessenger().messenger, amyScript.client,
    undefined, undefined, undefined, undefined, amyMail.mail);
  await b.handle(incoming("check Apex email"));
  const refused = amyScript.requests[1].at(-1).content[0];
  assert.equal(refused.is_error, true);
  assert.match(refused.content, /only Leo may ask about the mailbox/);
  assert.equal(amyMail.calls.length, 0);
  assert.ok(audit.entries.some((e) => e.event === "email_refused"));
});

test("agent: scheduled tasks read the inbox only if set up by an inbox reader", async () => {
  const { root } = tempDrive();
  const run = async (scheduled: any) => {
    const { client, requests } = fakeClaude([
      { content: [{ type: "tool_use", id: "t1", name: "search_email", input: {} }], stop_reason: "tool_use" },
      { content: [{ type: "text", text: "Done." }], stop_reason: "end_turn" },
    ]);
    const a = new Assistant(config(root), new Drive([{ name: "X drive", path: root }]), new MemoryStore(), new MemoryAuditLog(), fakeMessenger().messenger, client,
      undefined, undefined, undefined, undefined, fakeMail().mail);
    await a.handle({ ...incoming("Check new Apex email", "Scheduled task", ""), scheduled });
    return requests[1].at(-1).content[0];
  };
  assert.ok(!(await run({ id: "T1", name: "Apex", createdBy: "Leo", createdByPhone: "85290000001" })).is_error);
  assert.ok(!(await run({ id: "config", name: "Apex", createdBy: "config.json" })).is_error);
  assert.equal((await run({ id: "T2", name: "Apex", createdBy: "Amy", createdByPhone: "85290000002" })).is_error, true);
});

test("agent: email attachments go into the chat, or are saved without replacing files", async () => {
  const { root } = tempDrive();
  fs.mkdirSync(path.join(root, "Trading", "Email"));
  const { client } = fakeClaude([
    { content: [{ type: "tool_use", id: "t1", name: "email_attachment", input: { uid: 42, attachment: 0, action: "send_to_chat" } }], stop_reason: "tool_use" },
    { content: [{ type: "tool_use", id: "t2", name: "email_attachment", input: { uid: 42, attachment: 0, action: "save" } }], stop_reason: "tool_use" },
    { content: [{ type: "tool_use", id: "t3", name: "email_attachment", input: { uid: 42, attachment: 0, action: "save" } }], stop_reason: "tool_use" },
    { content: [{ type: "text", text: "Saved." }], stop_reason: "end_turn" },
  ]);
  const { sent, messenger } = fakeMessenger();
  const a = new Assistant(config(root), new Drive([{ name: "X drive", path: root }]), new MemoryStore(), new MemoryAuditLog(), messenger, client,
    undefined, undefined, undefined, undefined, fakeMail().mail);
  await a.handle({ ...incoming("save the NAV pack", "Leo", "85290000001"), chatId: "leo@s.whatsapp.net", isGroup: false });
  assert.match(sent[0].file!, /NAV pack\.csv$/);
  assert.ok(!fs.existsSync(sent[0].file!)); // the temporary copy is removed after sending
  assert.deepEqual(fs.readdirSync(path.join(root, "Trading", "Email")).sort(), ["NAV pack (2).csv", "NAV pack.csv"]);
  assert.equal(fs.readFileSync(path.join(root, "Trading", "Email", "NAV pack.csv"), "utf8"), "Class,NAV\nA,123.45\n");
});

test("agent: an inbox reader who isn't an approver needs YES to save an attachment", async () => {
  const { root } = tempDrive();
  fs.mkdirSync(path.join(root, "Trading", "Email"));
  const cfg = { ...config(root), emailReaders: ["85290000001", "85290000002"] };
  const { client } = fakeClaude([
    { content: [{ type: "tool_use", id: "t1", name: "email_attachment", input: { uid: 42, attachment: 0, action: "save" } }], stop_reason: "tool_use" },
    { content: [{ type: "text", text: "Waiting for Leo." }], stop_reason: "end_turn" },
  ]);
  const { sent, messenger } = fakeMessenger();
  const a = new Assistant(cfg, new Drive([{ name: "X drive", path: root }]), new MemoryStore(), new MemoryAuditLog(), messenger, client,
    undefined, undefined, undefined, undefined, fakeMail().mail);
  await a.handle(incoming("save the NAV pack"));
  assert.equal(fs.readdirSync(path.join(root, "Trading", "Email")).length, 0);
  const request = sent.find((s) => s.chatId === "85290000001@s.whatsapp.net")!;
  assert.match(request.text!, /Save email attachment "NAV pack.csv"/);
  const code = request.text!.match(/YES (\d{4})/)![1];
  assert.match((await a.handleApproval("85290000001", "Leo", `YES ${code}`))!, /Saved the attachment/);
  assert.deepEqual(fs.readdirSync(path.join(root, "Trading", "Email")), ["NAV pack.csv"]);
});

test("mailbox: attachment names, safe file names, and alert filters", async () => {
  const { alertMatches, alertText, attachmentNames, safeFileName } = await import("../src/mailbox.js");
  const structure = {
    type: "multipart/mixed",
    childNodes: [
      { type: "multipart/alternative", childNodes: [{ type: "text/plain" }, { type: "text/html" }] },
      { type: "application/pdf", disposition: "attachment", dispositionParameters: { filename: "NAV pack Oct.pdf" } },
      { type: "application/vnd.ms-excel", parameters: { name: "Holdings.xlsx" } },
    ],
  };
  assert.deepEqual(attachmentNames(structure), ["NAV pack Oct.pdf", "Holdings.xlsx"]);
  assert.equal(safeFileName("..\\..\\evil:name?.pdf"), "evil_name_.pdf");
  assert.equal(safeFileName(".."), "attachment");
  const m = { uid: 1, folder: "inbox" as const, date: "", from: "Apex <nav@apexgroup.com>", to: "", subject: "CDF NAV Pack", unread: true, attachments: ["a.pdf"] };
  const alert = { to: "Leo", from: ["apexgroup.com"], subjectContains: ["nav"], everyMinutes: 5 };
  assert.ok(alertMatches(alert, m));
  assert.ok(!alertMatches(alert, { ...m, from: "spam@x.com" }));
  assert.ok(alertMatches({ ...alert, from: [], subjectContains: [] }, { ...m, from: "anyone@x.com" }));
  assert.match(alertText("eileen@example.com", [m]), /CDF NAV Pack[\s\S]*Attachments: a\.pdf/);
});

// Quant trading program (read-only) --------------------------------------------------------------

async function tempQuant() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quant-"));
  const live = path.join(dir, "live");
  fs.mkdirSync(path.join(live, "records"), { recursive: true });
  fs.writeFileSync(path.join(dir, "settings.py"), "PAPER_ONLY = True                   # Leo's rule\nSEND_ORDERS = False\nIB_PORT = 4002   # paper\nALERT_TO = None\nHKFDB_TOKEN = 'x'\n");
  fs.writeFileSync(path.join(dir, "local_settings.py"), "HKFDB_TOKEN = 'secret-token'\n");
  fs.writeFileSync(path.join(live, "strategies.csv"),
    'strategy_id,strategy,code,params,capital_usd,insample_mdd,start_date,enabled\nccass_holder_flow_01810,ccass_holder_flow,01810,"ccass_id=C00019|holding_days=20",333000,18,2026-11-17,TRUE\n');
  fs.writeFileSync(path.join(live, "records", "2026-11-28_strategies.csv"), "strategy,pnl_usd,max_drawdown\nold,1,0\n");
  fs.writeFileSync(path.join(live, "records", "2026-11-30_strategies.csv"), "strategy,pnl_usd,max_drawdown\nccass_holder_flow_01810,-1234.5,0.02\n");
  fs.writeFileSync(path.join(live, "records", "2026-11-30_ib_account.csv"), "net_liquidation,margin_use\n1001234,0.12\n");
  fs.writeFileSync(path.join(live, "run_live.lock"), "4242");
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path.join(live, "oms.sqlite"));
  db.exec("create table orders (oms_order_id text, time text, broker text, symbol text, side text, qty real, order_type text, limit_price real, status text, filled_qty real, avg_fill_price real, broker_order_id text, reason text);");
  db.exec("create table risk_events (time text, level text, symbol text, strategy_id text, message text);");
  db.exec("insert into orders values ('O1', '2026-12-01 15:54:00', 'ib', 'HK.01810', 'SELL', 1000, 'LMT', 40.123, 'rejected', 0, 0, '', 'IB Error 110');");
  db.close();
  const outbox = fs.mkdtempSync(path.join(os.tmpdir(), "outbox-"));
  fs.mkdirSync(path.join(outbox, "sent"));
  const msg = (id: string, time: string, source: string, level: string, text: string) =>
    fs.writeFileSync(path.join(outbox, "sent", `${id}.json`), JSON.stringify({ id, time, source, to: "", level, text }));
  msg("a", "2026-12-01T15:54:10+08:00", "quant-platform live", "error", "OMS REJECTED: HK.01810 SELL 1,000: IB Error 110 price does not conform");
  msg("b", "2026-12-01T16:15:00+08:00", "quant-platform live", "info", "Daily summary 2026-12-01");
  msg("c", "2026-12-01T16:20:00+08:00", "other program", "info", "not quant");
  const run = async (cmd: string, args: string[]) => {
    if (cmd === "tasklist") return args[1] === "PID eq 4242" ? '"python.exe","4242","Console","1","250,000 K"\r\n' : "INFO: No tasks are running";
    if (cmd === "netstat") return [
      "  Proto  Local Address          Foreign Address        State           PID",
      "  TCP    127.0.0.1:4001         0.0.0.0:0              LISTENING       100",
      "  TCP    127.0.0.1:4002         0.0.0.0:0              LISTENING       200",
      "  TCP    127.0.0.1:4002         127.0.0.1:55000        ESTABLISHED     200",
      "  TCP    127.0.0.1:55000        127.0.0.1:4002         ESTABLISHED     4242",
    ].join("\r\n");
    throw new Error(`unexpected ${cmd}`);
  };
  const { Quant } = await import("../src/quant.js");
  return { dir, outbox, quant: new Quant({ dir, outboxDir: outbox, run, now: () => new Date("2026-12-01T09:00:00Z") }) };
}

test("quant: status shows runner, IB connection, settings, records and alerts", async () => {
  const { quant } = await tempQuant();
  const s: any = await quant.status();
  assert.equal(s.runner.running, true);
  assert.equal(s.runner.pid, 4242);
  assert.equal(s.runner.paper_gateway_listening, true);
  assert.equal(s.runner.live_gateway_4001_listening, true);
  assert.equal(s.runner.runner_connected_to_gateway, true);
  assert.equal(s.runner.stop_file, false);
  assert.deepEqual(s.settings, { PAPER_ONLY: "True", SEND_ORDERS: "False", IB_PORT: "4002", ALERT_TO: "None" });
  assert.equal(s.live_strategies[0].code, "01810");
  assert.equal(s.latest_records.date, "2026-11-30");
  assert.equal(s.latest_records.ib_account[0].net_liquidation, "1001234");
  assert.equal(s.oms_today.orders[0].reason, "IB Error 110");
  assert.deepEqual(s.recent_alerts.map((a: any) => a.text.slice(0, 5)), ["Daily", "OMS R"]);
});

test("quant: runner down and not connected", async () => {
  const { dir, outbox } = await tempQuant();
  const { Quant } = await import("../src/quant.js");
  const q = new Quant({ dir, outboxDir: outbox, run: async (cmd) => (cmd === "netstat" ? "  TCP    127.0.0.1:4001  0.0.0.0:0  LISTENING  100" : "INFO: No tasks are running") });
  const r: any = await q.runner();
  assert.equal(r.running, false);
  assert.equal(r.paper_gateway_listening, false);
  assert.equal(r.runner_connected_to_gateway, false);
  fs.rmSync(path.join(dir, "live", "run_live.lock"));
  fs.writeFileSync(path.join(dir, "live", "STOP"), "");
  const r2: any = await q.runner();
  assert.equal(r2.running, false);
  assert.equal(r2.stop_file, true);
});

test("quant: records by date, alerts filters, CSV quoting", async () => {
  const { quant } = await tempQuant();
  const old: any = quant.records("2026-11-28");
  assert.equal(old.strategies[0].strategy, "old");
  assert.equal(old.ib_account, "missing");
  assert.equal(quant.strategies()[0].params, "ccass_id=C00019|holding_days=20");
  assert.equal(quant.alerts({ level: "error" }).length, 1);
  assert.equal(quant.alerts({ contains: "error 110" }).length, 1);
  assert.equal(quant.alerts({ since: "2026-12-01T16:00:00+08:00" }).length, 1);
});

test("quant: positions file, dated copies, summary in status, and missing or stale files", async () => {
  const { dir, quant } = await tempQuant();
  const none: any = quant.positions();
  assert.match(none.note, /No live\\positions\.json yet/);
  const snap = {
    time: "2026-12-01T16:15:02", stage: "close", orders_sent: false, note: "SEND_ORDERS is off",
    account: { broker: "ib", net_liquidation_usd: 1000000, maint_margin_usd: 0, margin_use: 0 },
    gross_usd: 300000, net_usd: 300000, gross_pct_of_nav: 0.3, net_pct_of_nav: 0.3, reconciled: true, reconcile_breaks: [],
    symbols: [{ symbol: "HK.01810", target_qty: 8000, books_qty: 0, ib_qty: 0, books_minus_ib: 0, value_usd: 300000, pct_of_nav: 0.3 }],
    strategies: [{ strategy: "ccass_holder_flow_01810", symbol: "HK.01810", target_qty: 8000, book_qty: 0, last_signal: "entry" }],
  };
  const live = path.join(dir, "live");
  fs.mkdirSync(path.join(live, "positions"));
  fs.writeFileSync(path.join(live, "positions.json"), JSON.stringify(snap));
  fs.writeFileSync(path.join(live, "positions", "2026-12-01.json"), JSON.stringify(snap));
  fs.writeFileSync(path.join(live, "positions", "2026-11-30.json"), JSON.stringify({ ...snap, time: "2026-11-30T16:15:00", symbols: [] }));
  const now = new Date("2026-12-01T09:00:00Z");
  fs.utimesSync(path.join(live, "positions.json"), now, now);
  const p: any = quant.positions();
  assert.equal(p.stage, "close");
  assert.equal(p.symbols[0].target_qty, 8000);
  assert.equal(p.strategies[0].last_signal, "entry");
  assert.equal(p.stale_note, undefined);
  assert.deepEqual(p.other_dates, ["2026-12-01", "2026-11-30"]);
  const old: any = quant.positions("2026-11-30");
  assert.equal(old.time, "2026-11-30T16:15:00");
  assert.deepEqual(old.other_dates, ["2026-12-01"]);
  assert.match(quant.positions("2026-01-01").note as string, /No positions file/);
  assert.throws(() => quant.positions("1 Dec"), /YYYY-MM-DD/);
  const s: any = await quant.status();
  assert.equal(s.positions.reconciled, true);
  assert.deepEqual(s.positions.symbols, [{ symbol: "HK.01810", target_qty: 8000, ib_qty: 0, value_usd: 300000, pct_of_nav: 0.3 }]);
  const weekAgo = new Date("2026-11-24T09:00:00Z");
  fs.utimesSync(path.join(live, "positions.json"), weekAgo, weekAgo);
  assert.match((quant.positions() as any).stale_note, /more than a day old/);
  fs.writeFileSync(path.join(live, "positions.json"), "{half");
  assert.throws(() => quant.positions(), /not valid JSON/);
});

test("quant: OMS database is read-only and files outside or secret are refused", async () => {
  const { dir, quant } = await tempQuant();
  const r: any = await quant.query("select symbol, status from orders");
  assert.deepEqual(r.rows, [{ symbol: "HK.01810", status: "rejected" }]);
  for (const bad of ["delete from orders", "select 1; delete from orders", "update orders set qty = 0", "with x as (select 1) delete from orders", "pragma table_info(orders)"]) {
    await assert.rejects(quant.query(bad), /Only/);
  }
  assert.equal(((await quant.query("select count(*) n from orders")) as any).rows.length, 1);
  assert.throws(() => quant.read("local_settings.py"), /private/);
  assert.throws(() => quant.read("../../etc/passwd"), /outside/);
  assert.throws(() => quant.read("live/oms.sqlite"), /text files/);
  assert.match(String(quant.read("settings.py").text), /PAPER_ONLY/);
  const top: any = quant.list("");
  assert.ok(!top.files.some((f: any) => f.name === "local_settings.py"));
  assert.ok(top.folders.includes("live"));
  assert.ok(fs.existsSync(path.join(dir, "live", "oms.sqlite")));
});

test("agent: quant tools for staff only, and no order tools exist", async () => {
  const { root } = tempDrive();
  const { quant } = await tempQuant();
  const { client, requests } = fakeClaude([
    { content: [{ type: "tool_use", id: "q1", name: "quant_status", input: {} }], stop_reason: "tool_use" },
    { content: [{ type: "text", text: "Runner is up." }], stop_reason: "end_turn" },
    { content: [{ type: "tool_use", id: "q2", name: "quant_status", input: {} }], stop_reason: "tool_use" },
    { content: [{ type: "text", text: "Sorry." }], stop_reason: "end_turn" },
  ]);
  const { messenger } = fakeMessenger();
  const audit = new MemoryAuditLog();
  const a = new Assistant(config(root), new Drive([{ name: "X drive", path: root }]), new MemoryStore(), audit, messenger, client,
    undefined, undefined, undefined, undefined, undefined, quant);
  await a.handle(incoming("is the live runner ok?", "Leo", "85290000001"));
  assert.match(requests[1].at(-1).content[0].content, /"runner_connected_to_gateway":true/);
  await a.handle({ ...incoming("is the runner ok?"), chatId: "other@g.us" });
  const refused = requests[3].at(-1).content[0];
  assert.equal(refused.is_error, true);
  assert.match(refused.content, /Not allowed/);
  assert.ok(audit.entries.some((e) => e.event === "quant_refused"));
});

test("quant: proposed edits are checked; paper/live lines can't change", async () => {
  const { dir, quant } = await tempQuant();
  assert.throws(() => quant.prepareEdit({ path: "settings.py", edits: [{ find: "PAPER_ONLY = True", replace: "PAPER_ONLY = False" }] }), /paper\/live/);
  assert.throws(() => quant.prepareEdit({ path: "settings.py", edits: [{ find: "IB_PORT = 4002", replace: "IB_PORT = 4001" }] }), /paper\/live/);
  assert.throws(() => quant.prepareEdit({ path: "settings.py", content: "ALERT_TO = 'Leo'\n" }), /paper\/live/); // would drop PAPER_ONLY
  assert.throws(() => quant.prepareEdit({ path: "settings.py", edits: [{ find: "nope", replace: "x" }] }), /not found/);
  assert.throws(() => quant.prepareEdit({ path: "local_settings.py", content: "x" }), /private/);
  assert.throws(() => quant.prepareEdit({ path: "live/oms.sqlite", content: "x" }), /text files/);
  const r = quant.applyEdit({ path: "settings.py", edits: [{ find: "ALERT_TO = None", replace: "ALERT_TO = 'Leo'" }] }, new Date("2026-12-01T08:30:00Z"));
  assert.match(fs.readFileSync(path.join(dir, "settings.py"), "utf8"), /ALERT_TO = 'Leo'\nHKFDB/);
  assert.match(fs.readFileSync(path.join(dir, r.backup!), "utf8"), /ALERT_TO = None/);
  assert.match(r.backup!, /eileen-backups/);
});

test("agent: a quant fix waits for Leo's YES, even when Leo asks", async () => {
  const { root } = tempDrive();
  const { dir, quant } = await tempQuant();
  const edit = { path: "live/strategies.csv", edits: [{ find: "333000", replace: "300000" }], reason: "Capital typo." };
  const { client, requests } = fakeClaude([
    { content: [{ type: "tool_use", id: "e1", name: "quant_edit_file", input: edit }], stop_reason: "tool_use" },
    { content: [{ type: "text", text: "Waiting for your YES." }], stop_reason: "end_turn" },
    { content: [{ type: "tool_use", id: "e2", name: "quant_edit_file", input: { path: "settings.py", edits: [{ find: "SEND_ORDERS = False", replace: "SEND_ORDERS = True" }], reason: "x" } }], stop_reason: "tool_use" },
    { content: [{ type: "text", text: "Can't." }], stop_reason: "end_turn" },
  ]);
  const { sent, messenger } = fakeMessenger();
  const a = new Assistant(config(root), new Drive([{ name: "X drive", path: root }]), new MemoryStore(), new MemoryAuditLog(), messenger, client,
    undefined, undefined, undefined, undefined, undefined, quant);
  await a.handle(incoming("fix the capital", "Leo", "85290000001"));
  const csv = path.join(dir, "live", "strategies.csv");
  assert.match(fs.readFileSync(csv, "utf8"), /333000/);
  const request = sent.find((s) => s.chatId === "85290000001@s.whatsapp.net")!;
  assert.match(request.text!, /quant trading program[\s\S]*Capital typo[\s\S]*Old:\n333000\nNew:\n300000/);
  const code = request.text!.match(/YES (\d{4})/)![1];
  assert.match((await a.handleApproval("85290000001", "Leo", `YES ${code}`))!, /Approved .*Changed quant-platform/);
  assert.match(fs.readFileSync(csv, "utf8"), /300000/);
  await a.handle(incoming("turn on orders", "Leo", "85290000001"));
  const refused = requests[3].at(-1).content[0];
  assert.equal(refused.is_error, true);
  assert.match(refused.content, /paper\/live/);
  assert.equal(sent.filter((s) => s.chatId === "85290000001@s.whatsapp.net" && /Approval needed/.test(s.text ?? "")).length, 1);
});
