import { blockLength, estimateMinutes, pickRecommendations, recommend, repackSchedule } from "./engine.js";
import { addDays, formatRange, nowParts, relativeDay, uid } from "./time.js";

const PALETTE = ["#6D4AFF", "#E36A45", "#1F9D8A", "#C8962E", "#3A7BD5", "#D4537E", "#7C6AD8"];

const GENERIC_EMAIL = new Set([
  "gmail.com",
  "googlemail.com",
  "outlook.com",
  "hotmail.com",
  "yahoo.com",
  "icloud.com",
  "live.com",
]);

export function normalizeSchool(value) {
  let host = String(value || "").trim().toLowerCase();
  host = host.replace(/^https?:\/\//, "").split("/")[0].replace(/\.$/, "");
  if (!host) return "";
  if (!host.includes(".")) host = `${host}.managebac.com`;
  const allowed = host.endsWith(".managebac.com") || host.endsWith(".managebac.us") || host.endsWith(".managebac.cn");
  return allowed ? host : "";
}

export function profileFromGoogleName(raw) {
  const value = String(raw || "").replace(/\s+/g, " ").trim();
  const coded = value.match(/^Y0*(\d{1,2})[A-Za-z]?\s+(.+)$/);
  if (coded) return { name: coded[2].trim(), grade: `Year ${Number(coded[1])}` };
  return { name: value, grade: "" };
}

const HOST_LABELS = new Set(["com", "edu", "hk", "org", "net", "sch", "uk", "us", "cn", "au", "sg"]);
const ROLE_LABELS = new Set(["student", "students", "stu", "mail", "email"]);

export function schoolLabels(email) {
  const domain = String(email || "").trim().toLowerCase().split("@")[1] || "";
  if (!domain || GENERIC_EMAIL.has(domain)) return [];
  return domain.split(".").filter((label) => label.length >= 2 && !ROLE_LABELS.has(label) && !HOST_LABELS.has(label));
}

export function schoolHostFromEmail(email) {
  const school = schoolLabels(email)[0] || "";
  if (!school) return "";
  return normalizeSchool(`${school}.managebac.com`);
}

export function schoolMatchesEmail(email, schoolHost) {
  const host = normalizeSchool(schoolHost);
  if (!host) return false;
  const subdomain = host.split(".")[0];
  return schoolLabels(email).includes(subdomain);
}

export function managebacLoginUrl(schoolHost) {
  const host = normalizeSchool(schoolHost);
  return host ? `https://${host}/login` : "";
}

export function apiHostFor(schoolHost, chosen) {
  const pick = String(chosen || "");
  const known = ["api.managebac.com", "api.managebac.us", "api.us.managebac.com", "api.managebac.cn"];
  if (known.includes(pick)) return pick;
  if (String(schoolHost).endsWith(".managebac.us")) return "api.managebac.us";
  if (String(schoolHost).endsWith(".managebac.cn")) return "api.managebac.cn";
  return "api.managebac.com";
}

export function isConnected(state) {
  const link = state.managebac;
  return Boolean(link?.signedIn && link?.schoolHost);
}

export function classifyTask(task) {
  const name = `${task.name || ""} ${task.category?.name || ""} ${task.assessment_type?.name || ""} ${task.assessment_type?.kind || ""}`.toLowerCase();
  if (name.includes("exam")) return { type: "exam", difficulty: "hard" };
  if (name.includes("test") || name.includes("quiz")) return { type: "test", difficulty: "hard" };
  if (name.includes("project")) return { type: "project", difficulty: "hard" };
  if (name.includes("read")) return { type: "reading", difficulty: "easy" };
  if (name.includes("revision") || name.includes("review")) return { type: "revision", difficulty: "medium" };
  if (task.assessment_type?.kind === "summative") return { type: "assignment", difficulty: "hard" };
  return { type: "homework", difficulty: "medium" };
}

export function dueDate(value, today) {
  const match = String(value || "").match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : addDays(today, 7);
}

let running = null;

export function syncManageBac(state) {
  if (running) return running;
  running = runSync(state).finally(() => {
    running = null;
  });
  return running;
}

export async function beginSignIn(schoolHost, email) {
  const start = await portal("/api/managebac/login", { schoolHost, email: email || "" });
  if (start.error) throw new Error(start.error);
  if (start.state === "managebac" || start.skipped || start.state === "ready") return;
  const deadline = Date.now() + 4 * 60 * 1000;
  while (Date.now() < deadline) {
    await wait(1500);
    const status = await portal("/api/managebac/status", { schoolHost });
    if (status.state === "ready") return;
    if (status.state === "error") throw new Error(status.error || "Sign-in didn’t finish.");
  }
  throw new Error("Sign-in is still waiting. Use Google in the ManageBac window, then try again.");
}

async function runSync(state) {
  const link = state.managebac;
  if (!link?.schoolHost) throw new Error("Add your school’s ManageBac address.");
  dropSharedTask(state);
  const data = await portal("/api/managebac/tasks", { schoolHost: link.schoolHost });
  if (data.loggedOut) {
    link.signedIn = false;
    storeAnnouncements(state, { year: await yearAnnouncements(), classes: [] });
    throw new Error(data.error || "Press Sign in with Google on your school’s ManageBac page.");
  }
  if (data.error) throw new Error(data.error);
  const { date } = nowParts();
  let added = 0;
  let scheduled = 0;
  let updated = 0;
  for (const remote of data.tasks || []) {
    if (!remote.id || !remote.title) continue;
    const subjectId = ensureSubject(state, subjectLabel(remote.course));
    const outcome = importTask(state, {
      id: remote.id,
      name: remote.title,
      notes: remote.course || "",
      due_date: remote.due || "",
      category: { name: remote.course || "" },
      assessment_type: {},
    }, {
      subjectId,
      schoolHost: link.schoolHost,
      today: date,
      href: remote.href || "",
      done: isDone(remote.status),
    });
    added += outcome.added;
    updated += outcome.updated;
    scheduled += outcome.scheduled;
  }
  if (added > 0) {
    const parts = nowParts();
    repackSchedule(state, parts.date, parts.min);
  }
  link.signedIn = true;
  link.lastSync = new Date().toISOString();
  link.lastError = "";
  try {
    const board = await portal("/api/managebac/announcements", { schoolHost: link.schoolHost });
    if (!storeAnnouncements(state, board)) {
      link.lastError = board?.error || "ManageBac didn’t send class messages or year announcements.";
    }
  } catch (error) {
    state.announcements ||= [];
    link.lastError = error?.message || "Couldn’t load class messages or year announcements.";
  }
  return { added, updated, scheduled };
}

export function storeAnnouncements(state, board) {
  if (!board || board.error || board.loggedOut) return false;
  if (!Array.isArray(board.year) || !Array.isArray(board.classes)) return false;
  state.announcements = [
    ...(board.year || []).map((item) => announcementFrom(item, "year")),
    ...(board.classes || []).map((item) => announcementFrom(item, "class")),
  ].filter((item) => item.title).sort((a, b) => (b.sortAt || 0) - (a.sortAt || 0));
  return true;
}

function announcementFrom(item, kind) {
  return {
    id: `mb-${kind}-${item.id}`,
    kind,
    title: String(item.title || "").trim(),
    teacher: String(item.teacher || "Teacher").trim() || "Teacher",
    when: String(item.when || "").trim(),
    sortAt: Number(item.sortAt) || 0,
    description: String(item.description || "").trim(),
    images: (Array.isArray(item.images) ? item.images : []).map((src) => String(src || "").trim()).filter(allowedImage).slice(0, 2),
    links: (Array.isArray(item.links) ? item.links : []).map((link) => ({
      href: String(link?.href || "").trim(),
      text: String(link?.text || "").trim(),
    })).filter((link) => /^https?:\/\//i.test(link.href) && !/managebac\./i.test(link.href)).slice(0, 4),
    className: String(item.className || "").trim(),
  };
}

function isDone(status) {
  const value = String(status || "").toLowerCase();
  return value === "submitted" || value === "completed" || value === "complete" || value === "returned" || value === "excused";
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function allowedImage(src) {
  if (src.startsWith("/Announcement%20photos/") || src.startsWith("/Announcement photos/")) return true;
  return src.startsWith("https://") && src.includes("/attachments/");
}

const SHARED_TASK_ID = "inter-house-football-signup";
const MONTH_NUMBERS = {
  january: 1, jan: 1, february: 2, feb: 2, march: 3, mar: 3, april: 4, apr: 4,
  may: 5, june: 6, jun: 6, july: 7, jul: 7, august: 8, aug: 8,
  september: 9, sept: 9, sep: 9, october: 10, oct: 10, november: 11, nov: 11, december: 12, dec: 12,
};
const TASK_STATUSES = new Set([
  "pending", "submitted", "late", "missing", "overdue", "not submitted",
  "not assessed yet", "complete", "completed", "returned", "excused",
]);

function dropSharedTask(state) {
  state.tasks = (state.tasks || []).filter((task) => task.managebacId !== SHARED_TASK_ID && task.id !== `mb-${SHARED_TASK_ID}`);
}

async function yearAnnouncements() {
  try {
    const board = await loadBoard();
    return Array.isArray(board.year) ? board.year : [];
  } catch {
    return [];
  }
}

function htmlLines(html) {
  if (typeof DOMParser !== "undefined") {
    const doc = new DOMParser().parseFromString(String(html || ""), "text/html");
    return String(doc.body?.innerText || "").split(/\n/).map((line) => line.replace(/\u00a0/g, " ").trim()).filter(Boolean);
  }
  return String(html || "").replace(/<[^>]+>/g, "\n").split(/\n/).map((line) => line.replace(/\s+/g, " ").trim()).filter(Boolean);
}

function parseDue(value, category, today) {
  let month = null;
  let day = null;
  let year = null;
  let clock = null;
  let meridiem = null;
  for (const token of String(value || "").replace(/,/g, " ").split(/\s+/)) {
    const piece = token.replace(/^[.\s]+|[.\s]+$/g, "");
    if (!piece) continue;
    const monthKey = piece.toLowerCase().replace(/\.$/, "");
    if (month == null && MONTH_NUMBERS[monthKey]) {
      month = MONTH_NUMBERS[monthKey];
      continue;
    }
    if (clock == null && /^\d{1,2}:\d{2}$/.test(piece)) {
      clock = piece;
      continue;
    }
    if (piece.toUpperCase() === "AM" || piece.toUpperCase() === "PM") {
      meridiem = piece.toUpperCase();
      continue;
    }
    if (/^\d+$/.test(piece)) {
      const number = Number(piece);
      if (year == null && number > 2000) year = number;
      else if (day == null && number >= 1 && number <= 31) day = number;
    }
  }
  if (!(month && day && clock && meridiem)) return "";
  const [hourText, minuteText] = clock.split(":");
  let hour = Number(hourText);
  const minute = Number(minuteText);
  if (meridiem === "PM" && hour < 12) hour += 12;
  if (meridiem === "AM" && hour === 12) hour = 0;
  if (year == null) {
    year = today.getFullYear();
    const candidate = new Date(year, month - 1, day);
    if (category === "upcoming" && candidate < today && month < today.getMonth() + 1) year += 1;
    if (category !== "upcoming" && (candidate - today) / 86400000 > 45) year -= 1;
  }
  const stamp = new Date(year, month - 1, day, hour, minute);
  if (Number.isNaN(stamp.getTime()) || stamp.getMonth() !== month - 1) return "";
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function likelyTitle(value) {
  const title = String(value || "").trim();
  if (title.length < 3 || title.length > 180) return false;
  const lowered = title.toLowerCase();
  if (TASK_STATUSES.has(lowered) || ["upcoming", "past", "overdue", "show more", "tasks & deadlines"].includes(lowered)) return false;
  return true;
}

function taskHref(title, html) {
  const wanted = title.toLowerCase().replace(/\s+/g, " ");
  const pattern = /<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  let match = pattern.exec(String(html || ""));
  while (match) {
    const href = match[1];
    const text = match[2].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().toLowerCase();
    if (text === wanted && (href.includes("core_tasks") || href.includes("/tasks/"))) return href;
    match = pattern.exec(String(html || ""));
  }
  return "";
}

function taskIdFrom(href) {
  for (const marker of ["/core_tasks/", "/tasks/"]) {
    if (href.includes(marker)) {
      const piece = href.split(marker)[1].split("?")[0].split("/")[0];
      if (piece) return piece;
    }
  }
  return "";
}

function parseTasksPage(html, view, today) {
  const lines = htmlLines(html);
  const dueIndexes = lines.map((line, index) => (parseDue(line, view, today) ? index : -1)).filter((index) => index >= 0);
  const tasks = [];
  dueIndexes.forEach((dueIndex, position) => {
    const title = dueIndex ? lines[dueIndex - 1] : "";
    const due = parseDue(lines[dueIndex], view, today);
    if (!due || !likelyTitle(title)) return;
    const nextDue = dueIndexes[position + 1] ?? lines.length;
    const block = lines.slice(dueIndex, nextDue);
    const course = block[1] && !TASK_STATUSES.has(block[1].toLowerCase()) ? block[1] : "";
    const status = block.find((line) => TASK_STATUSES.has(line.toLowerCase())) || "";
    const href = taskHref(title, html);
    const id = taskIdFrom(href) || `${title}|${course}|${due}`;
    tasks.push({ id, title, course, due, status, href, view, key: `${id}|${due}` });
  });
  return tasks;
}

function classTargets(html, host) {
  const found = [];
  const seen = new Set();
  const pattern = /<a\b[^>]*href="([^"]*\/student\/classes\/(\d+))[^"]*"[^>]*>([\s\S]*?)<\/a>/gi;
  let match = pattern.exec(String(html || ""));
  while (match) {
    const id = match[2];
    const href = match[1];
    if (!seen.has(id) && !/\/(messages|discussions|tasks|units|files)\b/i.test(href)) {
      seen.add(id);
      const name = match[3].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
      found.push({ id, name });
    }
    match = pattern.exec(String(html || ""));
  }
  return found.map((item) => ({ url: `https://${host}/student/classes/${item.id}/messages`, name: item.name }));
}

function personName(value) {
  const text = String(value || "").trim();
  if (!text || text.length > 48 || /\d/.test(text)) return false;
  let words = text.replace(/\./g, "").split(/\s+/);
  if (words.length < 2 || words.length > 4) return false;
  if (["mr", "mrs", "ms", "miss", "dr", "mx"].includes(words[0].toLowerCase())) words = words.slice(1);
  return words.every((word) => word[0] && word[0] === word[0].toUpperCase() && /^[A-Za-z'-]+$/.test(word));
}

function parseClassPosts(html, className) {
  if (typeof DOMParser !== "undefined") {
    const doc = new DOMParser().parseFromString(String(html || ""), "text/html");
    const posts = [];
    for (const card of doc.querySelectorAll(".discussion")) {
      const link = [...card.querySelectorAll("a[href]")].find((node) => /\/(messages|discussions)\/\d+/.test(node.getAttribute("href") || ""));
      const href = link?.getAttribute("href") || "";
      const id = (href.match(/\/(?:messages|discussions)\/(\d+)/) || [])[1];
      const title = String(link?.textContent || "").replace(/\s+/g, " ").trim();
      if (!id || title.length < 2) continue;
      const time = card.querySelector("time");
      const lines = String(card.textContent || "").split(/\n/).map((line) => line.replace(/\s+/g, " ").trim()).filter(Boolean);
      const teacher = lines.find((line) => line.toLowerCase() !== title.toLowerCase() && personName(line)) || "";
      posts.push({
        id,
        title,
        teacher,
        when: String(time?.textContent || "").replace(/\s+/g, " ").trim(),
        sortAt: Date.parse(time?.getAttribute("datetime") || "") || 0,
        description: lines.filter((line) => line !== title && line !== teacher).join("\n").slice(0, 2000),
        className,
        images: [],
        links: [],
      });
    }
    if (posts.length) return posts;
  }
  const posts = [];
  const pattern = /<a\b[^>]*href="[^"]*\/(?:messages|discussions)\/(\d+)[^"]*"[^>]*>([\s\S]*?)<\/a>/gi;
  let match = pattern.exec(String(html || ""));
  while (match) {
    const title = match[2].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    if (title.length >= 2 && title.length <= 180) {
      posts.push({ id: match[1], title, teacher: "", when: "", sortAt: 0, description: "", className, images: [], links: [] });
    }
    match = pattern.exec(String(html || ""));
  }
  return posts;
}

async function studentPage(host, path) {
  let response;
  try {
    response = await fetch(`https://${host}${path}`, { credentials: "include", mode: "cors", redirect: "follow" });
  } catch (error) {
    const blocked = new Error("ManageBac did not let ORDUP read your Tasks and deadlines.");
    blocked.loggedOut = true;
    blocked.blocked = true;
    throw blocked;
  }
  const text = await response.text();
  const finalUrl = String(response.url || "");
  if (response.status === 401 || /\/login(?:[/?#]|$)/.test(finalUrl) || text.includes('"location":"/login"')) {
    const loggedOut = new Error("Press Sign in with Google on your school’s ManageBac page. Each student does this once.");
    loggedOut.loggedOut = true;
    throw loggedOut;
  }
  if (!response.ok) throw new Error("ManageBac didn’t send that list.");
  return text;
}

async function readTasks(host) {
  const today = new Date();
  const tasks = [];
  const seen = new Set();
  for (const view of ["upcoming", "past", "overdue"]) {
    const html = await studentPage(host, `/student/tasks_and_deadlines?view=${view}`);
    for (const task of parseTasksPage(html, view, today)) {
      if (seen.has(task.key)) continue;
      seen.add(task.key);
      tasks.push(task);
    }
  }
  return { tasks };
}

async function readAnnouncements(host) {
  const classesPage = await studentPage(host, "/student/classes");
  const classes = [];
  const seen = new Set();
  for (const target of classTargets(classesPage, host).slice(0, 30)) {
    const html = await studentPage(host, new URL(target.url).pathname);
    for (const post of parseClassPosts(html, target.name)) {
      if (!post.id || seen.has(post.id)) continue;
      seen.add(post.id);
      classes.push(post);
    }
  }
  return { year: await yearAnnouncements(), classes };
}

let boardPromise = null;

function loadBoard() {
  if (!boardPromise) {
    boardPromise = fetch("/school/board.json").then(async (response) => {
      if (!response.ok) throw new Error("ManageBac lists didn’t load.");
      const data = await response.json();
      if (!data || typeof data !== "object") throw new Error("ManageBac lists didn’t load.");
      return data;
    }).catch((error) => {
      boardPromise = null;
      throw error;
    });
  }
  return boardPromise;
}

async function postJson(path, body) {
  try {
    const response = await fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {}),
    });
    const type = response.headers.get("content-type") || "";
    if (!type.includes("json")) return null;
    const data = await response.json().catch(() => null);
    return data && typeof data === "object" ? data : null;
  } catch {
    return null;
  }
}

async function portal(path, body) {
  const posted = await postJson(path, body);
  if (posted) return posted;
  const host = normalizeSchool(body?.schoolHost);
  if (path.endsWith("/login")) return { state: "managebac", loginUrl: managebacLoginUrl(host) };
  if (path.endsWith("/status")) return { state: "managebac" };
  if (!host) throw new Error("Add your school’s ManageBac address.");
  try {
    if (path.endsWith("/tasks")) return await readTasks(host);
    if (path.endsWith("/announcements")) return await readAnnouncements(host);
  } catch (error) {
    if (error?.loggedOut) {
      return {
        loggedOut: true,
        error: error.blocked
          ? "ManageBac did not let ORDUP read your Tasks and deadlines. Press Sign in with Google on your school’s ManageBac page once, then return here."
          : error.message,
      };
    }
    throw error;
  }
  throw new Error("ManageBac lists didn’t load.");
}

function importTask(state, remote, context) {
  const kind = classifyTask(remote);
  const due = dueDate(remote.due_date, context.today);
  const id = `mb-${remote.id}`;
  const description = String(remote.notes || "").trim();
  const notes = "";
  const link = context.href || (context.schoolHost
    ? `https://${context.schoolHost}/student/tasks/${remote.id}`
    : "");
  let task = state.tasks.find((item) => item.id === id || item.managebacId === remote.id);
  if (task) {
    const changed = task.title !== remote.name || task.due !== due || task.description !== description || (context.done && task.status !== "completed");
    task.title = remote.name;
    task.description = description;
    task.due = due;
    task.subjectId = context.subjectId;
    task.link = link;
    task.managebacId = remote.id;
    if (context.done) markDone(state, task);
    if (changed) return { added: 0, updated: 1, scheduled: 0 };
    return { added: 0, updated: 0, scheduled: 0 };
  }
  const estimated = estimateMinutes(state, {
    subjectId: context.subjectId,
    type: kind.type,
    difficulty: kind.difficulty,
    title: remote.name,
    description,
  });
  task = {
    id,
    managebacId: remote.id,
    source: "managebac",
    subjectId: context.subjectId,
    type: kind.type,
    title: remote.name,
    description,
    assigned: context.today,
    due,
    difficulty: kind.difficulty,
    estimated,
    actual: null,
    priority: kind.type === "exam" || kind.type === "test" ? "high" : "medium",
    status: "unplanned",
    notes,
    link,
    attachmentName: "",
  };
  state.tasks.unshift(task);
  if (context.done) {
    markDone(state, task);
    return { added: 1, updated: 0, scheduled: 0 };
  }
  const slots = planTask(state, task, context.today);
  for (const slot of slots) {
    state.sessions.push({
      id: uid(),
      taskId: task.id,
      date: slot.date,
      start: slot.start,
      end: slot.end,
      status: "planned",
      label: slot.label || "",
    });
  }
  if (slots.length) task.status = "planned";
  noteNewTask(state, task, context.today);
  return { added: 1, updated: 0, scheduled: slots.length ? 1 : 0 };
}

function noteNewTask(state, task, today) {
  state.notices ||= [];
  const id = `mb-new-${task.id}`;
  if (state.notices.some((item) => item.id === id)) return;
  const subject = state.subjects.find((item) => item.id === task.subjectId);
  const session = state.sessions
    .filter((item) => item.taskId === task.id && item.status === "planned")
    .sort((a, b) => a.date.localeCompare(b.date) || a.start.localeCompare(b.start))[0];
  const when = session
    ? `${relativeDay(session.date, today)} ${formatRange(session.start, session.end)}`
    : "no recommended time";
  state.notices.unshift({
    id,
    title: `Task for ${subject?.name || "class"}, ${task.title}, ${when}`,
    body: "Added to Tasks.",
  });
  state.notices = state.notices.slice(0, 30);
}

function markDone(state, task) {
  task.status = "completed";
  for (const session of state.sessions) {
    if (session.taskId === task.id && session.status === "planned") session.status = "removed";
  }
}

function planTask(state, task, today) {
  if (!task.due || task.due < today) return [];
  const { min } = nowParts();
  const minutes = Number(task.estimated) || 30;
  const slots = pickRecommendations(recommend(state, {
    duration: blockLength(minutes),
    due: task.due,
    today,
    nowMin: min,
  }));
  return slots[0] ? [slots[0]] : [];
}

function subjectLabel(course) {
  const text = String(course || "Class").trim();
  const match = text.match(/:\s*([^[]+?)(?:\s*\[|\s*\(|$)/);
  return (match ? match[1] : text).trim() || "Class";
}

function ensureSubject(state, label) {
  const name = String(label || "Class").trim();
  const hay = name.toLowerCase();
  const existing = state.subjects.find((subject) => {
    const full = subject.name.toLowerCase();
    if (hay === full || hay === subject.short.toLowerCase()) return true;
    return full.length >= 4 && (hay.includes(full) || full.includes(hay));
  });
  if (existing) return existing.id;
  const id = `mb-${hay.replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 28) || "class"}`;
  const taken = state.subjects.find((subject) => subject.id === id);
  if (taken) return taken.id;
  state.subjects.push({
    id,
    name,
    short: name.split(/\s+/)[0].slice(0, 12),
    teacher: "",
    color: PALETTE[state.subjects.length % PALETTE.length],
  });
  return id;
}
