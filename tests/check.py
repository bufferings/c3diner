"""リポジトリの整合性と Worker の起動引数を、Claude Code を使わずに確認する。"""

import json
import re
import shutil
import subprocess
import tempfile
import unittest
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

            # claude --bg は標準入力も依頼文に足す。ファイルから渡しても二重にならないこと。
            stub.write_text('#!/bin/sh\ncat /dev/stdin > "$FAKE_STDIN"\n')
            source, seen = folder / "task.txt", folder / "stdin.txt"
            source.write_text(task, encoding="utf-8")
            with source.open() as stdin:
                subprocess.run(
                    ["/bin/sh", script, "demo"], cwd=folder, stdin=stdin, check=True,
                    env={"PATH": f"{folder}:/usr/bin:/bin", "FAKE_STDIN": str(seen)},
                )
            self.assertEqual(seen.read_text(), "")


if __name__ == "__main__":
    unittest.main()
