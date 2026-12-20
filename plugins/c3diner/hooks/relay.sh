#!/bin/sh
# Claude Code のフックから呼ばれ、質問と許可の確認を C3 Diner Hub に渡して答えを待つ。
# バックグラウンドセッション以外、または Hub が起動していなければ何も出力しない。
# そのときは Claude Code のいつもの確認に進む。Hub の答えはフックの JSON としてそのまま返す。
[ -n "${CLAUDE_JOB_DIR:-}" ] || exit 0
job=$(basename "$CLAUDE_JOB_DIR")
# Hub は 50 分で答えを諦めて空の応答を返す。ここ (55 分) とフックの timeout (60 分) はそれより長くする。
curl -fsS --noproxy '*' --max-time 3300 \
  -H 'Content-Type: application/json' -H "X-C3diner-Job: $job" \
  --data-binary @- "http://127.0.0.1:${C3DINER_HUB_PORT:-8765}/hook" 2>/dev/null || true
exit 0
