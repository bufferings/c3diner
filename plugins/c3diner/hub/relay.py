"""Claude Code のフックから呼ばれ、質問と許可の確認を C3 Diner Hub に渡して答えを待つ。

バックグラウンドセッション以外、または Hub が起動していなければ何も出力せずに終わる。
そのときは Claude Code の通常の確認に進む。
"""

import json
import os
import sys
import urllib.request
from pathlib import Path

DEFAULT_PORT = "8765"
# Hub は 50 分で答えを諦めて空の応答を返す。フックの timeout (60 分) より短くする。
WAIT_SECONDS = 55 * 60


def main():
    job_dir = os.environ.get("CLAUDE_JOB_DIR")
    if not job_dir:
        return
    hook = json.load(sys.stdin)
    event = hook.get("hook_event_name")
    tool = hook.get("tool_name")
    if event == "PreToolUse" and tool != "AskUserQuestion":
        return
    if event == "PermissionRequest" and tool in {"AskUserQuestion", "ExitPlanMode"}:
        return
    if event not in {"PreToolUse", "PermissionRequest"}:
        return

    port = os.environ.get("C3DINER_HUB_PORT", DEFAULT_PORT)
    body = json.dumps({"job": Path(job_dir).name, "hook": hook}).encode()
    request = urllib.request.Request(
        f"http://127.0.0.1:{port}/hook", body, {"Content-Type": "application/json"}
    )
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(request, timeout=WAIT_SECONDS) as response:
            reply = response.read()
    except OSError:
        return
    if not reply.strip():
        return
    decision = json.loads(reply)
    if isinstance(decision, dict):
        print(json.dumps(decision))


if __name__ == "__main__":
    main()
