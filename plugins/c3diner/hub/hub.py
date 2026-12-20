"""C3 Diner Hub: バックグラウンドの Worker の状態を一覧し、質問と許可の確認にブラウザから答える。

    python3 hub.py [--port 8765] [--cwd PATH]

Python 3 の標準ライブラリだけで動く。127.0.0.1 でだけ待ち受ける。
答えは relay.py (プラグインのフック) が待っている個別の確認にだけ届く。
"""

import argparse
import itertools
import json
import os
import secrets
import select
import socket
import subprocess
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

# relay.py の待ち時間とフックの timeout より短くし、Hub が答えを返す前に相手が消えないようにする。
HOLD_SECONDS = 50 * 60
AGENTS_CACHE_SECONDS = 3


class Hub:
    def __init__(self, cwd=None, claude="claude"):
        self.cwd = cwd
        self.claude = claude
        self.lock = threading.Lock()
        self.pending = {}
        self.ids = itertools.count(1)
        self.agents = (0.0, [], None)

    def add(self, job, hook):
        tool = hook.get("tool_name")
        kind = "question" if tool == "AskUserQuestion" else "permission"
        item = {
            "id": str(next(self.ids)),
            "job": job,
            "kind": kind,
            "tool": tool,
            "input": hook.get("tool_input") or {},
            "cwd": hook.get("cwd"),
            "since": time.time(),
            "event": threading.Event(),
            "reply": None,
        }
        with self.lock:
            self.pending[item["id"]] = item
        return item

    def remove(self, item):
        with self.lock:
            self.pending.pop(item["id"], None)

    def answer(self, item_id, action, answers=None, message=""):
        with self.lock:
            item = self.pending.get(item_id)
            if item is None:
                return False
            # 答えの形が誤っていれば ValueError で返し、確認は一覧に残す。
            item["reply"] = build_reply(item, action, answers or {}, message)
            del self.pending[item_id]
        item["event"].set()
        return True

    def public_pending(self):
        with self.lock:
            items = list(self.pending.values())
        return [
            {k: item[k] for k in ("id", "job", "kind", "tool", "input", "cwd", "since")}
            for item in items
        ]

    def sessions(self):
        with self.lock:
            fetched, sessions, error = self.agents
            if time.time() - fetched < AGENTS_CACHE_SECONDS:
                return sessions, error
        command = [self.claude, "agents", "--json", "--all"]
        if self.cwd:
            command += ["--cwd", self.cwd]
        try:
            result = subprocess.run(command, capture_output=True, text=True, timeout=15)
            if result.returncode != 0:
                raise RuntimeError(result.stderr.strip() or f"exit {result.returncode}")
            sessions = [s for s in json.loads(result.stdout) if s.get("kind") == "background"]
            error = None
        except (OSError, ValueError, RuntimeError, subprocess.TimeoutExpired) as exc:
            error = f"claude agents を読めませんでした: {exc}"
        with self.lock:
            self.agents = (time.time(), sessions, error)
        return sessions, error


def build_reply(item, action, answers, message):
    """Claude Code のフックが読む JSON を作る。"""
    if item["kind"] == "question":
        if action != "answer":
            raise ValueError(action)
        questions = [q.get("question") for q in item["input"].get("questions", [])]
        if set(answers) != set(questions) or not all(
            isinstance(v, str) and v.strip() for v in answers.values()
        ):
            raise ValueError("すべての質問に答えてください")
        return {
            "hookSpecificOutput": {
                "hookEventName": "PreToolUse",
                "permissionDecision": "allow",
                "updatedInput": {**item["input"], "answers": answers},
            }
        }
    if action == "allow":
        decision = {"behavior": "allow"}
    elif action == "deny":
        decision = {"behavior": "deny", "message": message.strip() or "Hub で拒否されました"}
    else:
        raise ValueError(action)
    return {"hookSpecificOutput": {"hookEventName": "PermissionRequest", "decision": decision}}


def peer_closed(sock):
    readable, _, _ = select.select([sock], [], [], 0)
    if not readable:
        return False
    try:
        return sock.recv(1, socket.MSG_PEEK) == b""
    except OSError:
        return True


class Handler(BaseHTTPRequestHandler):
    hub = None
    token = None
    port = None

    def log_message(self, *args):
        pass

    def allowed_host(self):
        return self.headers.get("Host") in {f"127.0.0.1:{self.port}", f"localhost:{self.port}"}

    def same_origin(self):
        origin = self.headers.get("Origin")
        return origin in {f"http://127.0.0.1:{self.port}", f"http://localhost:{self.port}"}

    def send(self, status, body=b"", content_type="application/json", headers=()):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        for key, value in headers:
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(body)

    def send_json(self, status, data):
        self.send(status, json.dumps(data, ensure_ascii=False).encode())

    def read_json(self):
        length = int(self.headers.get("Content-Length") or 0)
        return json.loads(self.rfile.read(length) or b"null")

    def do_GET(self):
        if not self.allowed_host():
            return self.send(403, b"forbidden", "text/plain")
        if self.path == "/":
            nonce = secrets.token_urlsafe(16)
            page = PAGE.replace("__NONCE__", nonce).replace("__TOKEN__", self.token)
            csp = (
                "default-src 'none'; "
                f"script-src 'nonce-{nonce}'; style-src 'nonce-{nonce}'; "
                "connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
            )
            return self.send(200, page.encode(), "text/html; charset=utf-8",
                             [("Content-Security-Policy", csp)])
        if self.path == "/api/state":
            if self.headers.get("X-Hub-Token") != self.token:
                return self.send(403, b"forbidden", "text/plain")
            sessions, error = self.hub.sessions()
            return self.send_json(200, {
                "sessions": sessions, "error": error, "pending": self.hub.public_pending(),
            })
        self.send(404, b"not found", "text/plain")

    def do_POST(self):
        if not self.allowed_host():
            return self.send(403, b"forbidden", "text/plain")
        if self.path == "/hook":
            # relay.py だけが使う。ブラウザからの送信は Origin が付くので断る。
            if "Origin" in self.headers:
                return self.send(403, b"forbidden", "text/plain")
            return self.hold()
        if self.path == "/api/answer":
            if (self.headers.get("X-Hub-Token") != self.token or not self.same_origin()
                    or self.headers.get("Content-Type") != "application/json"):
                return self.send(403, b"forbidden", "text/plain")
            try:
                data = self.read_json()
                done = self.hub.answer(
                    str(data["id"]), data["action"], data.get("answers"), data.get("message", "")
                )
            except (KeyError, TypeError, ValueError) as exc:
                return self.send_json(400, {"error": str(exc)})
            if not done:
                return self.send_json(409, {"error": "この確認はもう終わっています"})
            return self.send_json(200, {"ok": True})
        self.send(404, b"not found", "text/plain")

    def hold(self):
        try:
            data = self.read_json()
            item = self.hub.add(str(data["job"]), data["hook"])
        except (KeyError, TypeError, ValueError):
            return self.send(400)
        deadline = time.time() + HOLD_SECONDS
        try:
            while not item["event"].wait(1):
                # フックの打ち切りやセッションの停止で相手が消えたら、一覧から外す。
                if time.time() > deadline or peer_closed(self.connection):
                    self.hub.remove(item)
                    if time.time() > deadline:
                        self.send(200, b"")
                    return
            reply = item["reply"]
            self.send(200, b"" if reply is None else json.dumps(reply).encode())
        finally:
            self.hub.remove(item)


PAGE = r"""<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<title>C3 Diner Hub</title>
<style nonce="__NONCE__">
  body { font: 14px/1.6 system-ui, sans-serif; margin: 0; background: #f6f6f4; color: #222; }
  header { padding: 12px 24px; background: #222; color: #fff; display: flex; gap: 16px; align-items: baseline; }
  header h1 { font-size: 16px; margin: 0; }
  header span { color: #bbb; font-size: 12px; }
  main { padding: 16px 24px; max-width: 960px; }
  h2 { font-size: 15px; margin: 20px 0 8px; }
  .card { background: #fff; border: 1px solid #ddd; border-radius: 8px; padding: 12px 16px; margin-bottom: 12px; }
  .card.question { border-left: 4px solid #2b6cb0; }
  .card.permission { border-left: 4px solid #c05621; }
  .meta { color: #666; font-size: 12px; }
  .q { margin: 10px 0; }
  .q b { display: block; }
  label { display: block; margin: 2px 0; }
  .desc { color: #666; font-size: 12px; margin-left: 4px; }
  pre { background: #f2f2f2; padding: 8px; overflow: auto; max-height: 240px; white-space: pre-wrap; word-break: break-all; }
  input[type=text] { width: 60%; padding: 4px; }
  button { margin: 8px 8px 0 0; padding: 4px 12px; cursor: pointer; }
  .error { color: #b00; }
  table { border-collapse: collapse; width: 100%; background: #fff; }
  th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid #eee; vertical-align: top; }
  .state-blocked { color: #c05621; font-weight: bold; }
  .state-working { color: #2b6cb0; }
  .empty { color: #888; }
</style>
</head>
<body>
<header><h1>C3 Diner Hub</h1><span id="status">読み込み中</span></header>
<main>
  <h2>あなたの番</h2>
  <div id="pending"><p class="empty">待っている確認はありません。</p></div>
  <h2>担当</h2>
  <p id="agents-error" class="error"></p>
  <table><thead><tr><th>名前</th><th>状態</th><th>場所</th><th>参加</th></tr></thead><tbody id="sessions"></tbody></table>
</main>
<script nonce="__NONCE__">
const TOKEN = "__TOKEN__";
const cards = new Map();

function el(tag, attrs, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (k === "class") node.className = v; else node.setAttribute(k, v);
  }
  for (const c of children) node.append(c);
  return node;
}

async function send(item, body, card) {
  const error = card.querySelector(".error");
  error.textContent = "";
  card.querySelectorAll("button").forEach(b => b.disabled = true);
  const res = await fetch("/api/answer", {
    method: "POST",
    headers: {"Content-Type": "application/json", "X-Hub-Token": TOKEN},
    body: JSON.stringify({id: item.id, ...body}),
  }).catch(() => null);
  if (res && res.ok) { card.remove(); cards.delete(item.id); refresh(); return; }
  const data = res ? await res.json().catch(() => ({})) : {};
  error.textContent = data.error || "送れませんでした。Hub が動いているか確認してください。";
  card.querySelectorAll("button").forEach(b => b.disabled = false);
}

function sessionLabel(item, sessions) {
  const s = sessions.find(s => s.id === item.job);
  return (s && s.name ? s.name + " " : "") + "(" + item.job + ")";
}

function questionCard(item, card) {
  const fields = [];
  (item.input.questions || []).forEach((q, i) => {
    const box = el("div", {class: "q"}, el("b", {}, (q.header ? "[" + q.header + "] " : "") + q.question));
    const type = q.multiSelect ? "checkbox" : "radio";
    const name = "q" + item.id + "-" + i;
    for (const opt of q.options || []) {
      const input = el("input", {type, name, value: opt.label});
      box.append(el("label", {}, input, " " + opt.label, el("span", {class: "desc"}, opt.description || "")));
    }
    const other = el("input", {type, name, value: ""});
    const text = el("input", {type: "text", placeholder: "その他 (自由に書く)"});
    text.addEventListener("input", () => { other.checked = text.value !== ""; });
    box.append(el("label", {}, other, " その他: ", text));
    card.append(box);
    fields.push(() => {
      const picked = [...box.querySelectorAll("input:checked")].map(i => i === other ? text.value.trim() : i.value);
      return [q.question, picked.filter(Boolean).join(", ")];
    });
  });
  const answer = el("button", {}, "答える");
  answer.addEventListener("click", () => send(item, {action: "answer", answers: Object.fromEntries(fields.map(f => f()))}, card));
  return [answer];
}

function permissionCard(item, card) {
  const input = item.input || {};
  if (input.description) card.append(el("p", {}, input.description));
  card.append(el("pre", {}, JSON.stringify(input, null, 2)));
  const reason = el("input", {type: "text", placeholder: "拒否の理由 (任意。Claude に伝わる)"});
  card.append(reason);
  const allow = el("button", {}, "今回だけ許可");
  const deny = el("button", {}, "拒否");
  allow.addEventListener("click", () => send(item, {action: "allow"}, card));
  deny.addEventListener("click", () => send(item, {action: "deny", message: reason.value}, card));
  return [allow, deny];
}

function renderPending(pending, sessions) {
  const root = document.getElementById("pending");
  const ids = new Set(pending.map(p => p.id));
  for (const [id, card] of cards) if (!ids.has(id)) { card.remove(); cards.delete(id); }
  for (const item of pending) {
    if (cards.has(item.id)) continue;
    const card = el("div", {class: "card " + item.kind});
    const title = item.kind === "question" ? "質問" : "許可の確認: " + item.tool;
    card.append(el("div", {}, el("b", {}, title)),
      el("div", {class: "meta"}, sessionLabel(item, sessions) + " · " + (item.cwd || "") + " · " + new Date(item.since * 1000).toLocaleTimeString()));
    const buttons = item.kind === "question" ? questionCard(item, card) : permissionCard(item, card);
    card.append(el("div", {}, ...buttons), el("p", {class: "error"}),
      el("p", {class: "meta"}, "端末で答えるときは claude attach " + item.job +
        " で入り、Esc で止めてから返事を書く。止めるまでは、ここでも答えられる。"));
    cards.set(item.id, card);
    root.append(card);
  }
  const empty = root.querySelector(".empty");
  if (empty) empty.hidden = pending.length > 0;
}

function renderSessions(sessions, pending) {
  // Hub が答えを預かっている間、claude agents では working に見えるので、Hub 側で待ちを示す。
  const waiting = new Map();
  for (const p of pending) waiting.set(p.job, p.kind === "question" ? "質問" : "許可");
  const sorted = [...sessions].sort((a, b) => waiting.has(b.id) - waiting.has(a.id));
  const body = document.getElementById("sessions");
  body.replaceChildren(...sorted.map(s => {
    const hub = waiting.get(s.id);
    const state = hub ? "blocked" : (s.state || s.status || "");
    const wait = hub ? " (Hub で" + hub + "を待っています)" : s.waitingFor ? " (" + s.waitingFor + ")" : "";
    const command = "claude attach " + s.id;
    const copy = el("button", {}, "コピー");
    copy.addEventListener("click", () => navigator.clipboard.writeText(command));
    return el("tr", {},
      el("td", {}, (s.name || "") + " ", el("span", {class: "meta"}, s.id || "")),
      el("td", {class: "state-" + state}, state + wait),
      el("td", {class: "meta"}, s.cwd || ""),
      el("td", {}, el("code", {}, command), " ", copy));
  }));
  if (!sessions.length) body.append(el("tr", {}, el("td", {class: "empty", colspan: "4"}, "バックグラウンドの担当はいません。")));
}

async function refresh() {
  try {
    const res = await fetch("/api/state", {headers: {"X-Hub-Token": TOKEN}});
    const data = await res.json();
    renderPending(data.pending, data.sessions);
    renderSessions(data.sessions, data.pending);
    document.getElementById("agents-error").textContent = data.error || "";
    document.getElementById("status").textContent = "更新 " + new Date().toLocaleTimeString();
  } catch (e) {
    document.getElementById("status").textContent = "Hub に接続できません";
  }
}

refresh();
setInterval(refresh, 2000);
</script>
</body>
</html>
"""


def main():
    parser = argparse.ArgumentParser(description="C3 Diner Hub")
    parser.add_argument("--port", type=int, default=int(os.environ.get("C3DINER_HUB_PORT", "8765")),
                        help="既定は C3DINER_HUB_PORT か 8765。Worker 側にも同じ値を設定する")
    parser.add_argument("--cwd", help="このフォルダで起動した担当だけを一覧に出す")
    parser.add_argument("--claude", default="claude", help=argparse.SUPPRESS)
    args = parser.parse_args()
    Handler.hub = Hub(args.cwd, args.claude)
    Handler.token = secrets.token_urlsafe(24)
    Handler.port = args.port
    server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    server.daemon_threads = True
    print(f"C3 Diner Hub: http://127.0.0.1:{args.port}/  (止めるときは Ctrl+C)", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
