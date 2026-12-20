#!/bin/sh
# カレントディレクトリで起動し、ID と診断は Claude Code の出力のまま返す。
# claude --bg は標準入力も依頼文の後ろに足すので、読み終えた標準入力は渡さない。
set -eu
if [ "$#" -ne 1 ]; then
  echo '使い方: sh dispatch.sh 名前 < 依頼文' >&2
  exit 2
fi
case "$1" in
  ''|-*|*[!a-zA-Z0-9_-]*) echo 'セッション名を確認してください。' >&2; exit 2 ;;
esac
task=$(cat)
case "$task" in
  *[![:space:]]*) ;;
  *) echo '依頼文が空です。' >&2; exit 2 ;;
esac
plugin=$(CDPATH='' cd -P "$(dirname "$0")/../../.." && pwd)
test -f "$plugin/agents/worker.md" || { echo 'Worker 定義が見つかりません。' >&2; exit 1; }
exec claude --plugin-dir "$plugin" --bg --agent c3diner:worker --name "$1" \
  "明示的な依頼がない限りコミット、push、PR 作成はしないでください。
以下が今回の依頼です。
$task" </dev/null
