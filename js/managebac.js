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
  if (start.skipped || start.state === "ready") return;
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
  const data = await portal("/api/managebac/tasks", { schoolHost: link.schoolHost });
  if (data.loggedOut) {
    link.signedIn = false;
    throw new Error(data.error || "Sign in to ManageBac with Google again.");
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
  if (path.endsWith("/login")) return { state: "ready", skipped: true };
  if (path.endsWith("/status")) return { state: "ready" };
  const board = await loadBoard();
  if (path.endsWith("/tasks")) return { tasks: Array.isArray(board.tasks) ? board.tasks : [] };
  if (path.endsWith("/announcements")) {
    return {
      year: Array.isArray(board.year) ? board.year : [],
      classes: Array.isArray(board.classes) ? board.classes : [],
    };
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
