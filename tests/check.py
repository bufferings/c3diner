"""リポジトリの整合性と Worker の起動引数を、Claude Code を使わずに確認する。"""

import json
import os
import re
import shutil
import socket
import subprocess
import tempfile
import threading
import time
import unittest
import urllib.request
from html.parser import HTMLParser
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PLUGIN = ROOT / "plugins/c3diner"


def read(path):
    return path.read_text(encoding="utf-8")


class ReviewHTML(HTMLParser):
    def __init__(self):
        super().__init__()
        self.ids = []
        self.documents = []
        self.active_content = []

    def handle_starttag(self, tag, attrs):
        data = dict(attrs)
        if "id" in data:
            self.ids.append(data["id"])
        if tag == "main":
            self.documents.append((data.get("data-document"), data.get("data-revision")))
        if tag in {"script", "iframe", "object", "embed", "form", "link"} or any(
            key.startswith("on") or key in {"href", "src", "xlink:href"} for key in data
        ):
            self.active_content.append(tag)


class C3DinerTests(unittest.TestCase):
    def test_manifest(self):
        market = json.loads(read(ROOT / ".claude-plugin/marketplace.json"))
        plugin = json.loads(read(PLUGIN / ".claude-plugin/plugin.json"))
        self.assertEqual(market["name"], "c3diner")
        entry, = market["plugins"]
        self.assertEqual(ROOT / entry["source"], PLUGIN)
        self.assertEqual(entry["name"], plugin["name"])
        self.assertEqual(plugin["name"], "c3diner")

    def test_components(self):
        skills = {p.parent.name: p for p in (PLUGIN / "skills").glob("*/SKILL.md")}
        agents = {p.stem: p for p in (PLUGIN / "agents").glob("*.md")}
        self.assertEqual(set(agents), {"router", "worker"})
        self.assertNotIn("principles", skills)
        self.assertTrue(any(name.startswith("principle-") for name in skills))
        for name, path in {**agents, **skills}.items():
            header, body = read(path).split("---\n", 2)[1:]
            self.assertIn("name: " + name, header.splitlines())
            self.assertRegex(header, r"(?m)^description: \S")
            self.assertTrue(body.strip())
            self.assertIn(str(path.relative_to(ROOT)), read(ROOT / "README.md"))
        for path in ROOT.rglob("*.md"):
            source = read(path)
            for target in re.findall(r"\]\(([^)]+)\)", source):
                if not target.startswith("https://"):
                    self.assertTrue((path.parent / target).is_file(), (path, target))
            for name in re.findall(r"c3diner:([a-z0-9-]+)", source):
                self.assertIn(name, set(skills) | set(agents), path)

    def test_review_example(self):
        source = read(ROOT / "examples/hub-flow-r1.html")
        page = ReviewHTML()
        page.feed(source)
        self.assertEqual(page.documents, [("hub-flow", "1")])
        self.assertEqual(len(page.ids), len(set(page.ids)))
        self.assertTrue({"reply-route", "fallback"} <= set(page.ids))
        self.assertTrue(set(re.findall(r"url\(#([^)]+)\)", source)) <= set(page.ids))
        self.assertFalse(page.active_content)
        self.assertIn("default-src 'none'", source)

    def test_dispatch(self):
        with tempfile.TemporaryDirectory(prefix="c3diner test ") as tmp:
            folder = Path(tmp).resolve()
            plugin = folder / "テスト plugin"
            shutil.copytree(PLUGIN, plugin)
            script = plugin / "skills/delegation/scripts/dispatch.sh"
            stub = folder / "claude"
            stub.write_text('#!/bin/sh\nprintf "%s\\0" "$@"\nexit "$FAKE_STATUS"\n')
            stub.chmod(0o700)

            def run(args, task, status=0):
                return subprocess.run(
                    ["/bin/sh", script, *args], cwd=folder, input=task,
                    encoding="utf-8", capture_output=True,
                    env={"PATH": f"{folder}:/usr/bin:/bin", "FAKE_STATUS": str(status)},
                )

            task = '調査 "本"\n$(touch unexpected) $HOME\n--help | echo'
            result = run(["demo-1"], task)
            self.assertEqual(result.returncode, 0, result.stderr)
            args = result.stdout.split("\0")[:-1]
            self.assertEqual(args[:-1], [
                "--plugin-dir", str(plugin), "--bg", "--agent", "c3diner:worker", "--name", "demo-1"
            ])
            self.assertTrue(args[-1].endswith(task))
            self.assertFalse((folder / "unexpected").exists())
            for args in ([], ["a", "b"], ["--bad"], ["a;ls"], [""]):
                self.assertEqual(run(args, task).returncode, 2)
            self.assertEqual(run(["demo"], " \t\n").returncode, 2)
            self.assertEqual(run(["demo"], task, 9).returncode, 9)

    def test_hub_relay(self):
        hooks = json.loads(read(PLUGIN / "hooks/hooks.json"))["hooks"]
        self.assertEqual(set(hooks), {"PreToolUse", "PermissionRequest"})
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            port = probe.getsockname()[1]
        with tempfile.TemporaryDirectory(prefix="c3diner hub ") as tmp:
            folder = Path(tmp)
            stub = folder / "claude"
            stub.write_text('#!/bin/sh\necho \'[{"kind":"background","id":"job1","state":"working"},'
                            '{"kind":"interactive"}]\'\n')
            stub.chmod(0o700)
            hub = subprocess.Popen(
                ["python3", PLUGIN / "hub/hub.py", "--port", str(port), "--claude", stub],
                stdout=subprocess.PIPE, text=True,
            )
            self.addCleanup(hub.stdout.close)
            self.addCleanup(hub.kill)
            self.assertIn(str(port), hub.stdout.readline())
            base = f"http://127.0.0.1:{port}"
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

            def relay(hook, job=True):
                env = {"PATH": os.environ["PATH"], "C3DINER_HUB_PORT": str(port)}
                if job:
                    env["CLAUDE_JOB_DIR"] = str(folder / "jobs/job1")
                return subprocess.run(
                    ["python3", PLUGIN / "hub/relay.py"], input=json.dumps(hook),
                    capture_output=True, text=True, env=env, timeout=30,
                )

            def call(path, data=None, origin=base, token=None):
                headers = {"Host": f"127.0.0.1:{port}"}
                if token:
                    headers["X-Hub-Token"] = token
                if data is not None:
                    headers |= {"Content-Type": "application/json", "Origin": origin}
                    data = json.dumps(data).encode()
                request = urllib.request.Request(base + path, data, headers)
                try:
                    with opener.open(request, timeout=10) as response:
                        return response.status, response.read()
                except urllib.error.HTTPError as error:
                    return error.code, error.read()

            status, page = call("/")
            token = re.search(r'const TOKEN = "([^"]+)"', page.decode())[1]
            self.assertEqual(call("/api/state")[0], 403)

            def wait_pending():
                for _ in range(50):
                    state = json.loads(call("/api/state", token=token)[1])
                    if state["pending"]:
                        return state
                    time.sleep(0.1)
                self.fail("pending item not shown")

            def answer_async(hook):
                box = {}
                thread = threading.Thread(target=lambda: box.update(result=relay(hook)))
                thread.start()
                return thread, box

            question = {"question": "どちら？", "header": "方式", "multiSelect": False,
                        "options": [{"label": "A", "description": ""}, {"label": "B", "description": ""}]}
            ask = {"hook_event_name": "PreToolUse", "tool_name": "AskUserQuestion",
                   "tool_input": {"questions": [question]}, "cwd": tmp}
            thread, box = answer_async(ask)
            state = wait_pending()
            self.assertEqual([s["id"] for s in state["sessions"]], ["job1"])
            item, = state["pending"]
            self.assertEqual((item["job"], item["kind"]), ("job1", "question"))
            answer = {"id": item["id"], "action": "answer", "answers": {"どちら？": "B"}}
            self.assertEqual(call("/api/answer", answer, origin="http://evil.example", token=token)[0], 403)
            self.assertEqual(call("/api/answer", answer)[0], 403)
            self.assertEqual(call("/api/answer", {**answer, "answers": {}}, token=token)[0], 400)
            self.assertEqual(call("/api/answer", answer, token=token)[0], 200)
            thread.join(30)
            output = json.loads(box["result"].stdout)["hookSpecificOutput"]
            self.assertEqual(output["permissionDecision"], "allow")
            self.assertEqual(output["updatedInput"]["answers"], {"どちら？": "B"})
            self.assertEqual(output["updatedInput"]["questions"], [question])
            self.assertEqual(call("/api/answer", answer, token=token)[0], 409)

            bash = {"hook_event_name": "PermissionRequest", "tool_name": "Bash",
                    "tool_input": {"command": "rm -rf build"}, "cwd": tmp}
            for action, expected in (("deny", "deny"), ("allow", "allow")):
                thread, box = answer_async(bash)
                item, = wait_pending()["pending"]
                self.assertEqual(call("/api/answer", {"id": item["id"], "action": action,
                                                      "message": "不要"}, token=token)[0], 200)
                thread.join(30)
                decision = json.loads(box["result"].stdout)["hookSpecificOutput"]["decision"]
                self.assertEqual(decision["behavior"], expected)
            thread, box = answer_async(bash)
            item, = wait_pending()["pending"]
            self.assertEqual(call("/api/answer", {"id": item["id"], "action": "terminal"},
                                  token=token)[0], 400)
            self.assertEqual(len(wait_pending()["pending"]), 1)
            self.assertEqual(call("/api/answer", {"id": item["id"], "action": "allow"},
                                  token=token)[0], 200)
            thread.join(30)

            gone = subprocess.Popen(
                ["python3", PLUGIN / "hub/relay.py"], stdin=subprocess.PIPE, text=True,
                env={"PATH": os.environ["PATH"], "C3DINER_HUB_PORT": str(port),
                     "CLAUDE_JOB_DIR": str(folder / "jobs/job1")},
            )
            gone.stdin.write(json.dumps(bash))
            gone.stdin.close()
            wait_pending()
            gone.kill()
            gone.wait()
            for _ in range(50):
                if not json.loads(call("/api/state", token=token)[1])["pending"]:
                    break
                time.sleep(0.1)
            else:
                self.fail("pending item stayed after the hook ended")

            self.assertEqual(relay(bash, job=False).stdout, "")
            self.assertEqual(relay({**ask, "tool_name": "Bash"}).stdout, "")
            hub.kill()
            hub.wait()
            self.assertEqual(relay(bash).returncode, 0)
            self.assertEqual(relay(bash).stdout, "")


if __name__ == "__main__":
    unittest.main()
