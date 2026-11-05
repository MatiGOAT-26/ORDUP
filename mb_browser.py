"""Open the student's ManageBac login and read their own tasks after they sign in."""

import json
import os
import re
import socket
import struct
import subprocess
import time
import threading
from base64 import b64decode, b64encode
from datetime import datetime
from urllib.parse import urljoin, urlparse
from urllib.request import urlopen

CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
PORT = 9333
PROFILE = os.path.expanduser("~/Library/Application Support/Ordup/chrome")
MODE = os.path.expanduser("~/Library/Application Support/Ordup/chrome-mode")
MONTHS = {
    "jan": 1, "feb": 2, "mar": 3, "apr": 4, "may": 5, "jun": 6,
    "jul": 7, "aug": 8, "sep": 9, "sept": 9, "oct": 10, "nov": 11, "dec": 12,
}
STATUSES = {
    "pending", "submitted", "late", "missing", "overdue", "not submitted",
    "not assessed yet", "complete", "completed", "returned", "excused",
}
EMAIL_RE = re.compile(r"[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}")
_login_email = ""
_google_clicked = False
_hinted = False
_photo_lock = threading.Lock()


def school_host(value):
    host = str(value or "").strip().lower()
    host = host.replace("https://", "").replace("http://", "").split("/")[0].strip(".")
    if host and "." not in host:
        host = f"{host}.managebac.com"
    if host.endswith(".managebac.com") or host.endswith(".managebac.us") or host.endswith(".managebac.cn"):
        return host
    return ""


def start_login(host, email=""):
    global _login_email, _google_clicked, _hinted
    host = school_host(host)
    if not host:
        return {"error": "Add your school’s ManageBac address."}
    if not os.path.exists(CHROME):
        return {"error": "Google Chrome is needed for ManageBac sign-in."}
    found = EMAIL_RE.search(str(email or "").strip())
    _login_email = found.group(0).lower() if found else ""
    _google_clicked = False
    _hinted = False
    launch(host, visible=True)
    if not page_on_host(host):
        open_page(f"https://{host}/login")
    return {"state": "waiting"}


def login_status(host):
    host = school_host(host)
    if not debugger_up():
        return {"state": "waiting"}
    hint_google_account()
    page = page_on_host(host)
    if not page:
        return {"state": "waiting"}
    parsed = urlparse(page.get("url") or "")
    if (parsed.hostname or "").lower() != host:
        return {"state": "waiting"}
    path = parsed.path.lower()
    if path.startswith("/login") or path.startswith("/auth") or "/session" in path:
        click_google_sign_in(page)
        return {"state": "waiting"}
    try:
        locked = call_page(page["webSocketDebuggerUrl"], "Runtime.evaluate", {
            "expression": "Boolean(document.querySelector('input[type=password]'))",
            "returnByValue": True,
        })
    except Exception:
        return {"state": "waiting"}
    if locked.get("result", {}).get("value"):
        return {"state": "waiting"}
    return {"state": "ready"}


def click_matching_account(page, email):
    expression = """(email => {
      const wanted = String(email || "").toLowerCase();
      function all(node, out) {
        out.push(node);
        if (node.shadowRoot) all(node.shadowRoot, out);
        for (const child of node.children || []) all(child, out);
        return out;
      }
      const nodes = all(document.documentElement, []);
      const hit = nodes.find((node) => {
        if (!node.getAttribute) return false;
        const marker = (node.getAttribute("data-email") || node.getAttribute("data-identifier") || "").toLowerCase();
        if (marker === wanted) return true;
        const text = node.innerText || node.textContent || "";
        return text.length < 80 && text.toLowerCase().split(/\\n/).some((line) => line.trim() === wanted);
      });
      if (!hit) return false;
      const target = (hit.closest && hit.closest("[role='link'], [role='button'], button, a, li")) || hit;
      target.click();
      return true;
    })(%s)""" % json.dumps(email)
    try:
        result = call_page(page["webSocketDebuggerUrl"], "Runtime.evaluate", {
            "expression": expression,
            "returnByValue": True,
        })
    except Exception:
        return False
    return bool(result.get("result", {}).get("value"))


def click_google_sign_in(page):
    global _google_clicked
    if _google_clicked:
        return
    try:
        result = call_page(page["webSocketDebuggerUrl"], "Runtime.evaluate", {
            "expression": """(() => {
              const nodes = [...document.querySelectorAll("a, button")];
              const hit = nodes.find((node) => /google/i.test((node.innerText || node.getAttribute("aria-label") || "")));
              if (!hit) return false;
              hit.click();
              return true;
            })()""",
            "returnByValue": True,
        })
    except Exception:
        return
    if result.get("result", {}).get("value"):
        _google_clicked = True


def hint_google_account():
    global _hinted
    if _hinted or not _login_email:
        return
    try:
        found = pages()
    except Exception:
        return
    for page in found:
        parsed = urlparse(page.get("url") or "")
        host = (parsed.hostname or "").lower()
        if host != "accounts.google.com":
            continue
        path = parsed.path.lower()
        if any(part in path for part in ("challenge", "pwd", "signin/v2/challenge")):
            _hinted = True
            return
        if click_matching_account(page, _login_email):
            _hinted = True
        return


def fetch_tasks(host):
    host = school_host(host)
    if not host:
        return {"error": "Add your school’s ManageBac address."}
    if not debugger_up():
        launch(host, visible=False)
    today = datetime.now()
    tasks = []
    seen = set()
    for view in ("upcoming", "past", "overdue"):
        snapshot = read_live_view(host, view)
        if snapshot.get("loggedOut"):
            return {"loggedOut": True, "error": "Sign in to ManageBac with Google again."}
        if snapshot.get("error"):
            return snapshot
        for task in parse_view(snapshot.get("lines") or [], snapshot.get("links") or [], view, today):
            if task["key"] in seen:
                continue
            seen.add(task["key"])
            tasks.append(task)
    return {"tasks": tasks}


def read_live_view(host, view):
    url = f"https://{host}/student/tasks_and_deadlines?view={view}"
    page = page_on_host(host)
    if not page:
        if debugger_up():
            open_page(url)
        page = wait_for_page(host)
    if not page:
        return {"loggedOut": True}
    if view not in (page.get("url") or ""):
        try:
            call_page(page["webSocketDebuggerUrl"], "Page.navigate", {"url": url})
        except Exception:
            open_page(url)
    expression = """(() => {
      const loggedOut = Boolean(document.querySelector("input[type=password]")) || location.pathname.indexOf("/login") === 0;
      const lines = (document.body && document.body.innerText ? document.body.innerText : "").split(/\\n/).map((line) => line.replace(/\\u00a0/g, " ").trim()).filter(Boolean);
      const links = [...document.querySelectorAll("a[href]")].map((node) => ({
        text: (node.innerText || "").replace(/\\s+/g, " ").trim(),
        href: node.href || ""
      }));
      const ready = loggedOut || lines.some((line) => /tasks\\s*&\\s*deadlines/i.test(line));
      return { loggedOut, lines, links, ready };
    })()"""
    for _ in range(40):
        time.sleep(0.25)
        page = page_on_host(host)
        if not page or view not in (page.get("url") or ""):
            continue
        try:
            result = call_page(page["webSocketDebuggerUrl"], "Runtime.evaluate", {
                "expression": expression,
                "returnByValue": True,
            })
        except Exception:
            continue
        value = result.get("result", {}).get("value")
        if isinstance(value, dict) and value.get("ready"):
            return value
    return {"error": "ManageBac didn’t finish loading your tasks."}


def parse_view(lines, links, category, today):
    cleaned = [str(line).strip() for line in lines if str(line).strip()]
    due_indexes = [index for index, line in enumerate(cleaned) if parse_due(line, category, today)]
    tasks = []
    for position, due_index in enumerate(due_indexes):
        title = cleaned[due_index - 1] if due_index else ""
        due = parse_due(cleaned[due_index], category, today)
        if not due or not likely_title(title):
            continue
        next_due = due_indexes[position + 1] if position + 1 < len(due_indexes) else len(cleaned)
        block = cleaned[due_index:next_due]
        course = block[1] if len(block) > 1 and block[1].lower() not in STATUSES else ""
        status = next((line for line in block if line.lower() in STATUSES), "")
        href = href_for(title, links)
        task_id = task_id_from(href) or f"{title}|{course}|{due['date']}"
        tasks.append({
            "id": task_id,
            "title": title,
            "course": course,
            "due": due["date"],
            "status": status,
            "href": href,
            "view": category,
            "key": f"{task_id}|{due['date']}",
        })
    return tasks


def parse_due(value, category, today):
    month = day = year = None
    clock = meridiem = None
    for token in str(value).replace(",", " ").split():
        piece = token.strip(".,")
        if not piece:
            continue
        if piece.lower() in MONTHS and month is None:
            month = MONTHS[piece.lower()]
            continue
        if clock is None and ":" in piece and piece.replace(":", "").isdigit():
            clock = piece
            continue
        if piece.upper() in {"AM", "PM"}:
            meridiem = piece.upper()
            continue
        if piece.isdigit():
            number = int(piece)
            if year is None and number > 2000:
                year = number
            elif day is None and 1 <= number <= 31:
                day = number
    if not (month and day and clock and meridiem):
        return None
    hour_text, minute_text = clock.split(":", 1)
    hour = int(hour_text)
    minute = int(minute_text)
    if meridiem == "PM" and hour < 12:
        hour += 12
    if meridiem == "AM" and hour == 12:
        hour = 0
    if year is None:
        year = today.year
        try:
            candidate = datetime(year, month, day)
        except ValueError:
            return None
        if category == "upcoming" and candidate.date() < today.date() and month < today.month:
            year += 1
        if category != "upcoming" and (candidate.date() - today.date()).days > 45:
            year -= 1
    try:
        datetime(year, month, day, hour, minute)
    except ValueError:
        return None
    return {"date": f"{year:04d}-{month:02d}-{day:02d}"}


def likely_title(value):
    if not value or len(value) < 3 or len(value) > 180:
        return False
    lowered = value.lower()
    if lowered in STATUSES or lowered in {"upcoming", "past", "overdue", "show more"}:
        return False
    return True


def href_for(title, links):
    wanted = " ".join(title.lower().split())
    for link in links:
        text = " ".join(str(link.get("text") or "").lower().split())
        href = str(link.get("href") or "")
        if text == wanted and ("core_tasks" in href or "/tasks/" in href):
            return href
    return ""


def fetch_announcements(host):
    host = school_host(host)
    if not host:
        return {"error": "Add your school’s ManageBac address."}
    if not debugger_up():
        launch(host, visible=False)
    home = read_board(host, f"https://{host}/student")
    if home.get("loggedOut"):
        return {"loggedOut": True, "error": "Sign in to ManageBac with Google again."}
    if home.get("error"):
        return home
    year_posts = []
    seen_year = set()
    for url in year_board_urls(host, home.get("links") or []):
        board = read_board(host, url)
        if board.get("loggedOut"):
            return {"loggedOut": True, "error": "Sign in to ManageBac with Google again."}
        if board.get("error"):
            continue
        posts = [item for item in (board.get("posts") or []) if item.get("id")]
        for item in posts:
            if item["id"] in seen_year:
                continue
            seen_year.add(item["id"])
            year_posts.append(clean_post(item, "year", ""))
        if year_posts:
            break
    class_links = list(home.get("links") or [])
    if not class_message_targets(host, class_links):
        classes_page = read_board(host, f"https://{host}/student/classes")
        if classes_page.get("loggedOut"):
            return {"loggedOut": True, "error": "Sign in to ManageBac with Google again."}
        if not classes_page.get("error"):
            class_links = classes_page.get("links") or []
    class_posts = []
    seen_class = set()
    for class_url, class_name in class_message_targets(host, class_links):
        board = read_board(host, class_url)
        if board.get("loggedOut"):
            return {"loggedOut": True, "error": "Sign in to ManageBac with Google again."}
        if board.get("error"):
            continue
        name = class_label(class_name or board.get("heading") or "Class")
        message_url = class_message_url(host, class_url, board.get("links") or [])
        if message_url and urlparse(message_url).path.rstrip("/") != urlparse(class_url).path.rstrip("/"):
            board = read_board(host, message_url)
            if board.get("loggedOut"):
                return {"loggedOut": True, "error": "Sign in to ManageBac with Google again."}
            if board.get("error"):
                continue
        for item in board.get("posts") or []:
            if not item.get("id") or item["id"] in seen_class:
                continue
            seen_class.add(item["id"])
            class_posts.append(clean_post(item, "class", name))
    return {"year": newest_first(year_posts), "classes": newest_first(class_posts)}


def year_board_urls(host, links):
    found = []
    roots = []
    for link in links:
        href = absolute_url(host, link.get("href"))
        path = urlparse(href).path.rstrip("/").lower()
        text = " ".join(str(link.get("text") or "").lower().split())
        if "/classes/" in path or not path.startswith("/student/"):
            continue
        if "/discussions" in path and any(part in path for part in ("/ib", "/myp", "/pyp", "/groups/", "/year")):
            found.append(href.split("?", 1)[0])
        if re.fullmatch(r"/student/(ib|myp|pyp|cp|c1)", path) or re.fullmatch(r"/student/groups/\d+", path) or re.fullmatch(r"/student/year[-_]groups/\d+", path):
            roots.append(href.split("?", 1)[0])
        if text in {"year group", "year groups", "discussions", "announcements", "messages"} and "/student/" in path and "/classes/" not in path:
            if path.endswith("/discussions") or path.endswith("/messages"):
                found.append(href.split("?", 1)[0])
            elif text.startswith("year"):
                roots.append(href.split("?", 1)[0])
    for programme in ("ib", "myp", "pyp"):
        found.insert(0, f"https://{host}/student/{programme}/discussions")
    for root in roots:
        if root.rstrip("/").endswith(("/ib", "/myp", "/pyp")):
            found.append(root.rstrip("/") + "/discussions")
    unique = []
    for url in found:
        if url not in unique:
            unique.append(url)
    return unique[:6]


def class_message_targets(host, links):
    found = []
    seen = set()
    for link in links:
        href = absolute_url(host, link.get("href"))
        path = urlparse(href).path.rstrip("/")
        match = re.fullmatch(r"/student/classes/(\d+)", path, re.I)
        if not match or match.group(1) in seen:
            continue
        seen.add(match.group(1))
        name = " ".join(str(link.get("text") or "").split())
        found.append((f"https://{host}{path}", name))
    return found


def class_label(name):
    return re.sub(r"^\s*\d{4}\s*[-–]\s*\d{2,4}\s*:\s*", "", " ".join(str(name or "").split())).strip()


def class_message_url(host, class_url, links):
    messages = ""
    discussions = ""
    for link in links:
        href = absolute_url(host, link.get("href"))
        path = urlparse(href).path.rstrip("/").lower()
        text = " ".join(str(link.get("text") or "").lower().split())
        if not path.startswith(urlparse(class_url).path.rstrip("/").lower()):
            continue
        if path.endswith("/messages") or text == "messages":
            messages = href.split("?", 1)[0]
        elif path.endswith("/discussions") or text in {"discussions", "class stream"}:
            discussions = href.split("?", 1)[0]
    return messages or discussions or class_url.rstrip("/") + "/messages"


def announcement_focus(host, board):
    for link in board.get("links") or []:
        href = absolute_url(host, link.get("href"))
        text = " ".join(str(link.get("text") or "").lower().split())
        if text in {"announcement", "announcements"} or "discussion_type=announcement" in href.lower() or "category=announcement" in href.lower():
            if href.startswith("http"):
                return href
    return ""


def absolute_url(host, href):
    raw = str(href or "").strip()
    if not raw or raw.startswith("#") or raw.startswith("javascript:"):
        return ""
    return urljoin(f"https://{host}/", raw)


def clean_post(item, kind, class_name):
    title = " ".join(str(item.get("title") or "").split())
    blob = str(item.get("blob") or "")
    lines = [line.strip() for line in blob.splitlines() if line.strip()]
    when = " ".join(str(item.get("when") or "").split())
    teacher = ""
    body = []
    for line in lines:
        compact = " ".join(line.split())
        if compact.lower() == title.lower():
            continue
        if compact.lower() in {"announcement", "in announcement", "pinned", "homework", "deadline", "message", "messages", "comment", "comments", "reply", "replies", "open discussion", "show more", "class messages", "create messages"}:
            continue
        if not when and DATE_HINT.search(compact) and len(compact) < 70:
            when = compact
            continue
        if not teacher and person_name(compact):
            teacher = compact
            continue
        body.append(compact)
    description = "\n".join(body).strip()
    if description.lower().startswith(title.lower()):
        description = description[len(title):].strip(" \n:-")
    images = []
    for src in item.get("images") or []:
        photo = attachment_url(src)
        if photo and photo not in images:
            images.append(photo)
        if len(images) == (2 if kind == "year" else 1):
            break
    links = post_links(item.get("links"))
    stamp = str(item.get("stamp") or "").strip()
    return {
        "id": str(item.get("id")),
        "title": title[:180],
        "teacher": teacher or "Teacher",
        "when": when,
        "sortAt": message_time(stamp or when),
        "description": description[:2000],
        "images": images,
        "links": links,
        "className": " ".join(str(class_name or "").split())[:80],
    }


def attachment_url(value):
    parsed = urlparse(str(value or "").strip())
    host = (parsed.hostname or "").lower()
    allowed = host == "managebac.com" or host.endswith(".managebac.com") or host.endswith(".managebac.us") or host.endswith(".managebac.cn")
    if parsed.scheme != "https" or not allowed or not parsed.path.startswith("/attachments/"):
        return ""
    return parsed.geturl()[:900]


def post_links(items):
    found = []
    seen = set()
    for item in items or []:
        href = str((item or {}).get("href") or "").strip()
        parsed = urlparse(href)
        host = (parsed.hostname or "").lower()
        if parsed.scheme not in {"http", "https"} or not host or "managebac." in host:
            continue
        if href in seen:
            continue
        seen.add(href)
        text = " ".join(str((item or {}).get("text") or "").split())
        if not text or text.lower() in {"comment", "comments", "reply", "replies"}:
            text = host[4:] if host.startswith("www.") else host
        found.append({"href": href[:500], "text": text[:120]})
        if len(found) == 4:
            break
    return found


def fetch_attachment(url):
    target = attachment_url(url)
    if not target:
        return None
    with _photo_lock:
        return _fetch_attachment(target)


def _fetch_attachment(target):
    host = (urlparse(target).hostname or "").lower()
    if not debugger_up():
        launch(host, visible=False)
    version = json.loads(urlopen(f"http://127.0.0.1:{PORT}/json/version", timeout=2).read().decode("utf-8"))
    created = call_page(version["webSocketDebuggerUrl"], "Target.createTarget", {"url": "about:blank"})
    target_id = created.get("targetId")
    page = None
    for _ in range(20):
        page = next((item for item in pages() if item.get("id") == target_id), None)
        if page:
            break
        time.sleep(0.1)
    if not page:
        return None
    client = SocketClient(page["webSocketDebuggerUrl"])
    try:
        client.request("Network.enable", {})
        client.request("Page.navigate", {"url": target})
        client.socket.settimeout(2)
        deadline = time.time() + 12
        request_id = ""
        mime = "image/jpeg"
        while time.time() < deadline:
            try:
                message = client.receive()
            except (TimeoutError, socket.timeout):
                if request_id:
                    break
                continue
            params = message.get("params") or {}
            if message.get("method") == "Network.responseReceived":
                response = params.get("response") or {}
                content_type = str(response.get("mimeType") or "").split(";", 1)[0].strip().lower()
                if content_type.startswith("image/"):
                    request_id = params.get("requestId") or ""
                    mime = content_type
            if message.get("method") == "Network.loadingFinished" and request_id and params.get("requestId") == request_id:
                break
        if not request_id:
            return None
        client.socket.settimeout(20)
        body = client.request("Network.getResponseBody", {"requestId": request_id})
        data = body.get("body") or ""
        raw = b64decode(data) if body.get("base64Encoded") else data.encode("utf-8", "surrogateescape")
        if not _image_bytes(raw):
            return None
        return raw, mime
    except Exception:
        return None
    finally:
        client.close()
        try:
            call_page(version["webSocketDebuggerUrl"], "Target.closeTarget", {"targetId": target_id})
        except Exception:
            pass


def _image_bytes(raw):
    if not raw or len(raw) >= 4_000_000:
        return False
    return raw.startswith((b"\xff\xd8\xff", b"\x89PNG", b"GIF8", b"RIFF")) or b"ftyp" in raw[:16]


def newest_first(posts):
    ranked = []
    for index, item in enumerate(posts):
        stamp = item.get("sortAt") or 0
        ranked.append((1 if stamp else 0, stamp, -index, item))
    ranked.sort(reverse=True)
    return [item for _, _, _, item in ranked]


def message_time(value):
    text = " ".join(str(value or "").split())
    if not text:
        return 0
    iso = re.match(r"(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?", text)
    if iso:
        year, month, day, hour, minute = iso.groups()
        try:
            return datetime(int(year), int(month), int(day), int(hour or 0), int(minute or 0)).timestamp()
        except ValueError:
            return 0
    ago = re.search(r"(\d+)\s+(minute|hour|day|week)s?\s+ago", text, re.I)
    if ago:
        span = {"minute": 60, "hour": 3600, "day": 86400, "week": 604800}[ago.group(2).lower()]
        return time.time() - int(ago.group(1)) * span
    if re.search(r"\b(?:just now|today)\b", text, re.I):
        return time.time()
    if re.search(r"\byesterday\b", text, re.I):
        return time.time() - 86400
    named = re.search(
        r"\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:,\s*(\d{4}))?(?:[^0-9]{0,12}(\d{1,2}):(\d{2})\s*(am|pm)?)?",
        text,
        re.I,
    )
    if not named:
        return 0
    month = MONTHS[named.group(1).lower()[:3] if named.group(1).lower() != "sept" else "sept"]
    year = int(named.group(3) or datetime.now().year)
    hour = int(named.group(4) or 0)
    minute = int(named.group(5) or 0)
    meridiem = (named.group(6) or "").lower()
    if meridiem == "pm" and hour < 12:
        hour += 12
    if meridiem == "am" and hour == 12:
        hour = 0
    try:
        return datetime(year, month, int(named.group(2)), hour, minute).timestamp()
    except ValueError:
        return 0


def person_name(value):
    if not value or len(value) > 48 or any(char.isdigit() for char in value):
        return False
    words = value.replace(".", "").split()
    if not 2 <= len(words) <= 4:
        return False
    if words[0].lower().rstrip(".") in {"mr", "mrs", "ms", "miss", "dr", "mx"}:
        words = words[1:]
    return all(word[:1].isupper() and word.replace("-", "").replace("'", "").isalpha() for word in words)


DATE_HINT = re.compile(
    r"(\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2}(?:,\s+\d{4})?\b|"
    r"\b\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?(?:\s+\d{4})?\b|"
    r"\b(?:yesterday|today|tomorrow)\b|\b\d+\s+(?:minute|hour|day|week)s?\s+ago\b)",
    re.I,
)


def read_board(host, url):
    page = page_on_host(host)
    if not page:
        if debugger_up():
            open_page(url)
        page = wait_for_page(host)
    if not page:
        return {"loggedOut": True}
    target = urlparse(url)
    current = urlparse(page.get("url") or "")
    if current.hostname != host or current.path.rstrip("/") != target.path.rstrip("/"):
        try:
            call_page(page["webSocketDebuggerUrl"], "Page.navigate", {"url": url})
        except Exception:
            open_page(url)
    for _ in range(24):
        time.sleep(0.25)
        page = page_on_host(host)
        if not page:
            continue
        current = urlparse(page.get("url") or "")
        if current.hostname != host or current.path.rstrip("/") != target.path.rstrip("/"):
            continue
        try:
            result = call_page(page["webSocketDebuggerUrl"], "Runtime.evaluate", {
                "expression": BOARD_EXPRESSION,
                "returnByValue": True,
                "awaitPromise": True,
            })
        except Exception:
            continue
        value = result.get("result", {}).get("value")
        if isinstance(value, dict) and value.get("ready"):
            return value
    return {"error": "ManageBac didn’t finish loading that page."}


BOARD_EXPRESSION = r"""(async () => {
  const clean = (value) => String(value || "").replace(/\u00a0/g, " ").replace(/[ \t]+\n/g, "\n").replace(/[ \t]{2,}/g, " ").trim();
  const loggedOut = Boolean(document.querySelector("input[type=password]")) || location.pathname.indexOf("/login") === 0;
  const links = [...document.querySelectorAll("a[href]")].map((node) => ({
    text: clean(node.innerText).slice(0, 80),
    href: node.getAttribute("href") || ""
  })).filter((item) => item.href && item.text);
  const headingNode = document.querySelector("h1");
  const heading = clean(headingNode && headingNode.innerText);
  for (let step = 0; step < 25; step += 1) {
    const more = [...document.querySelectorAll("a, button")].find((node) => /^show more$/i.test(clean(node.innerText)));
    if (!more) break;
    const before = document.querySelectorAll(".discussion").length;
    more.click();
    await new Promise((resolve) => setTimeout(resolve, 400));
    if (document.querySelectorAll(".discussion").length === before) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      if (document.querySelectorAll(".discussion").length === before) break;
    }
  }
  const generic = /^(comment|comments|reply|replies|announcement|announcements|in announcement|pinned|message|messages|homework|deadline|show more|open discussion)$/i;
  const posts = [];
  const seen = new Set();
  const cards = loggedOut ? [] : [...document.querySelectorAll(".discussion")];
  for (const card of cards) {
    const idLinks = [...card.querySelectorAll("a[href]")].filter((node) => /\/(discussions|messages)\/\d+/.test(node.getAttribute("href") || ""));
    const titleLink = idLinks.find((node) => {
      const path = (node.getAttribute("href") || "").split("?")[0].split("#")[0];
      const text = clean(node.innerText).replace(/\s+/g, " ");
      return /\/(discussions|messages)\/\d+$/.test(path) && text.length >= 2 && text.length <= 180 && !generic.test(text);
    });
    const idLink = titleLink || idLinks[0];
    const match = idLink && (idLink.getAttribute("href") || "").match(/\/(discussions|messages)\/(\d+)/);
    const id = match && match[2];
    const title = titleLink ? clean(titleLink.innerText).replace(/\s+/g, " ") : "";
    if (!id || seen.has(id) || title.length < 2 || title.length > 180) continue;
    seen.add(id);
    const badge = [...card.querySelectorAll("span, em, strong, p")].map((node) => clean(node.innerText).replace(/\s+/g, " ")).find((text) => /^(announcement|homework|deadline|message)$/i.test(text)) || "";
    const timeNode = card.querySelector("time");
    const stamp = timeNode ? (timeNode.getAttribute("datetime") || "") : "";
    const when = timeNode ? clean(timeNode.innerText).replace(/\s+/g, " ") || stamp : "";
    const images = [...card.querySelectorAll("img")].map((img) => {
      const listed = [img.currentSrc, img.src, img.getAttribute("data-src"), img.getAttribute("data-original")];
      const set = img.getAttribute("srcset") || "";
      set.split(",").forEach((part) => listed.push(part.trim().split(/\s+/)[0]));
      return listed.find((src) => /^https?:/i.test(src || "") && /\/attachments\//.test(src)) || "";
    }).filter(Boolean);
    const seenLink = new Set();
    const postLinks = [];
    for (const node of card.querySelectorAll("a[href]")) {
      const href = node.href || "";
      if (!/^https?:\/\//i.test(href) || /managebac\./i.test(href) || seenLink.has(href)) continue;
      seenLink.add(href);
      postLinks.push({ href, text: clean(node.innerText).replace(/\s+/g, " ").slice(0, 120) });
      if (postLinks.length === 4) break;
    }
    posts.push({ id, title, when, stamp, badge, announcement: /announcement/i.test(badge), blob: clean(card.innerText).slice(0, 2500), images: images.slice(0, 2), links: postLinks, href: (titleLink || idLink).href });
  }
  const bodyText = clean(document.body && document.body.innerText);
  const board = /\/(discussions|messages)(\/|$)/.test(location.pathname);
  const ready = loggedOut || (document.readyState === "complete" && (!board || posts.length > 0 || /discussion|message|announcement|not found/i.test(bodyText)));
  if (!ready || loggedOut) return { loggedOut, ready, links, heading, posts: [] };
  return { loggedOut, ready: true, links, heading, posts };
})()"""


def task_id_from(href):
    for marker in ("/core_tasks/", "/tasks/"):
        if marker in href:
            tail = href.split(marker, 1)[1].split("?", 1)[0].strip("/")
            piece = tail.split("/")[0]
            if piece:
                return piece
    return ""


def launch(host, visible, start_url=""):
    mode = "visible" if visible else "hidden"
    if debugger_up():
        if visible and current_mode() != "visible":
            quit_chrome()
        else:
            return
    os.makedirs(PROFILE, exist_ok=True)
    os.makedirs(os.path.dirname(MODE), exist_ok=True)
    with open(MODE, "w", encoding="utf-8") as handle:
        handle.write(mode)
    args = [
        CHROME,
        f"--user-data-dir={PROFILE}",
        f"--remote-debugging-port={PORT}",
        "--remote-allow-origins=*",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-sync",
    ]
    if visible:
        args.append(start_url or f"https://{host}/login")
    else:
        args.append("--headless=new")
        args.append("about:blank")
    subprocess.Popen(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    for _ in range(40):
        if debugger_up():
            return
        time.sleep(0.25)
    raise RuntimeError("Chrome didn’t open.")


def current_mode():
    try:
        with open(MODE, encoding="utf-8") as handle:
            return handle.read().strip()
    except OSError:
        return ""


def quit_chrome():
    if not debugger_up():
        return
    try:
        version = json.loads(urlopen(f"http://127.0.0.1:{PORT}/json/version", timeout=2).read().decode("utf-8"))
        call_page(version["webSocketDebuggerUrl"], "Browser.close", {})
    except Exception:
        pass
    for _ in range(40):
        if not debugger_up():
            return
        time.sleep(0.25)


def debugger_up():
    try:
        with urlopen(f"http://127.0.0.1:{PORT}/json/version", timeout=0.5) as response:
            return response.status == 200
    except Exception:
        return False


def pages():
    with urlopen(f"http://127.0.0.1:{PORT}/json/list", timeout=2) as response:
        data = json.loads(response.read().decode("utf-8"))
    return [item for item in data if item.get("type") == "page" and item.get("webSocketDebuggerUrl")]


def page_on_host(host):
    try:
        found = pages()
    except Exception:
        return None
    for page in found:
        if urlparse(page.get("url") or "").hostname == host:
            return page
    return None


def wait_for_page(host):
    for _ in range(20):
        page = page_on_host(host)
        if page:
            return page
        time.sleep(0.25)
    return None


def open_page(url):
    version = json.loads(urlopen(f"http://127.0.0.1:{PORT}/json/version", timeout=2).read().decode("utf-8"))
    socket_url = version["webSocketDebuggerUrl"]
    call_page(socket_url, "Target.createTarget", {"url": url})


def call_page(ws_url, method, params):
    client = SocketClient(ws_url)
    try:
        return client.request(method, params)
    finally:
        client.close()


class SocketClient:
    def __init__(self, ws_url):
        parsed = urlparse(ws_url)
        self.socket = socket.create_connection((parsed.hostname, parsed.port or 80), timeout=20)
        key = b64encode(os.urandom(16)).decode()
        path = parsed.path or "/"
        if parsed.query:
            path = f"{path}?{parsed.query}"
        request = (
            f"GET {path} HTTP/1.1\r\n"
            f"Host: {parsed.hostname}:{parsed.port}\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\n"
            "Sec-WebSocket-Version: 13\r\n\r\n"
        )
        self.socket.sendall(request.encode())
        buffered = b""
        while b"\r\n\r\n" not in buffered:
            chunk = self.socket.recv(4096)
            if not chunk:
                raise RuntimeError("Chrome closed the connection.")
            buffered += chunk
        if b" 101 " not in buffered.split(b"\r\n", 1)[0]:
            raise RuntimeError("Couldn’t connect to Chrome.")
        self.pending = buffered.split(b"\r\n\r\n", 1)[1]
        self.next_id = 1

    def request(self, method, params):
        message_id = self.next_id
        self.next_id += 1
        self.send({"id": message_id, "method": method, "params": params})
        while True:
            message = self.receive()
            if message.get("id") == message_id:
                if "error" in message:
                    raise RuntimeError(message["error"].get("message") or "Chrome rejected the request.")
                return message.get("result") or {}

    def send(self, payload):
        data = json.dumps(payload).encode()
        mask = os.urandom(4)
        header = bytearray([0x81])
        length = len(data)
        if length < 126:
            header.append(0x80 | length)
        elif length < 65536:
            header.append(0x80 | 126)
            header += struct.pack(">H", length)
        else:
            header.append(0x80 | 127)
            header += struct.pack(">Q", length)
        masked = bytes(byte ^ mask[index % 4] for index, byte in enumerate(data))
        self.socket.sendall(header + mask + masked)

    def receive(self):
        while True:
            opcode, payload = self.read_frame()
            if opcode == 8:
                raise RuntimeError("Chrome closed the connection.")
            if opcode == 9:
                self.pong(payload)
                continue
            if opcode == 1:
                return json.loads(payload.decode())

    def read_frame(self):
        header = self.read_bytes(2)
        opcode = header[0] & 0x0F
        length = header[1] & 0x7F
        if length == 126:
            length = struct.unpack(">H", self.read_bytes(2))[0]
        elif length == 127:
            length = struct.unpack(">Q", self.read_bytes(8))[0]
        if header[1] & 0x80:
            mask = self.read_bytes(4)
            payload = bytes(byte ^ mask[index % 4] for index, byte in enumerate(self.read_bytes(length)))
        else:
            payload = self.read_bytes(length)
        return opcode, payload

    def read_bytes(self, count):
        data = self.pending
        self.pending = b""
        while len(data) < count:
            chunk = self.socket.recv(max(4096, count - len(data)))
            if not chunk:
                raise RuntimeError("Chrome closed the connection.")
            data += chunk
        self.pending = data[count:]
        return data[:count]

    def pong(self, payload):
        header = bytearray([0x8A])
        mask = os.urandom(4)
        header.append(0x80 | len(payload))
        masked = bytes(byte ^ mask[index % 4] for index, byte in enumerate(payload))
        self.socket.sendall(header + mask + masked)

    def close(self):
        try:
            self.socket.close()
        except Exception:
            pass
