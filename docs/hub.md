# C3 Diner Hub

複数の Worker が動いていても、ひとつの画面から「誰がいま何をしていて、自分はどこで答えればよいか」が分かるようにする。

最初の形は、自分で起動するローカルの Web ページにした。Mac アプリや専用リポジトリ `c3diner-hub` は、このページで足りなくなってから検討する。

## 使い方

C3 Diner を育てるときのクローンで、[Bun](https://bun.sh) を使って起動し、表示された URL をブラウザで開く。止めるときは Ctrl+C。

```sh
cd hub
bun install
bun server.ts
```

[server.ts](../hub/server.ts) 一つのプロセスが、React の画面 ([app.tsx](../hub/app.tsx)) を配信し、フックの受け口も持つ。`127.0.0.1:8765` で待ち受ける。ポートを変えるときは、Worker を起動する端末にも同じ `C3DINER_HUB_PORT` を設定する。このフォルダの担当だけを並べるときは `--cwd "$PWD"` を付ける。

- **あなたの番**　バックグラウンドの Worker の質問 (AskUserQuestion) と許可の確認が並ぶ。選択肢か自由記述で答える、今回だけ許可する、理由を添えて拒否する、のどれかを選ぶ。
- **端末で答える**　`claude attach ID` で入り、Esc でその確認を止めてから返事を書く。止めるまでは Hub でも答えられるので、途中で気が変わっても戻れる。止めると Hub のカードは消える。
- **担当**　`claude agents --json --all` のバックグラウンドの担当を数秒ごとに読み、状態と `claude attach ID` を並べる。Hub が答えを預かっている間、`claude agents` では `working` (status `busy`) に見えるため、その担当は Hub が「blocked (Hub で質問を待っています)」と表示して上に並べる。

完了したあとの追加の指示は、今は `claude attach ID` で送る。

## 仕組み

C3 Diner プラグインの [hooks.json](../plugins/c3diner/hooks/hooks.json) が、質問の前 (PreToolUse) と許可の確認 (PermissionRequest) で [relay.sh](../plugins/c3diner/hooks/relay.sh) を呼ぶ。relay.sh は sh と curl だけで、確認の内容を Hub に渡し、Hub で答えが決まるまで待つ。答えはフックの戻り値として、待っているその確認だけに返る。Worker 側に Bun は要らない。

| 場面 | 動き |
| --- | --- |
| 通常の会話 (`CLAUDE_JOB_DIR` がない) | relay.sh は何もしない。いつもの確認が出る |
| Hub を起動していない | 接続できず、何もしない。いつもの確認が出る |
| 50 分答えなかった | Hub が空の応答を返し、いつもの確認が出る |
| Worker が止まった | 待っていた接続が切れ、Hub の一覧から消える |

Hub が答えるまで、端末にはいつもの確認が出ない。いつもの確認に渡すと、外から答える公式の方法がなく Hub に戻せないため、Hub から渡すボタンは置かない。一つの答えが別の確認に流用されることもない。

## 安全のために

- 127.0.0.1 だけで待ち受け、Host が `127.0.0.1` か `localhost` でない要求は断る。
- 画面の API には独自ヘッダーを、回答の送信にはさらに同じ Origin を求める。ほかの Web ページからは読み取りも送信もできない。フックの受け口は Origin の付いた要求を断る。
- 許可は「今回だけ」。許可ルールの追加やモードの変更は Hub からはしない。
- 画面は確認の内容を文字としてだけ表示する。Content-Security-Policy で外部の読み込みを止める。

## Mac で確かめたこと

2026-12-20、CLI 2.1.353 と Bun 版の Hub で確かめた。

- Hub で質問に答えると、Worker はその答えで先に進む。
- 答えを預かっている間、`claude agents` では `working` (status `busy`) に見える。
- attach した端末で Esc を押すと、Hub のカードが消え、端末に書いた返事で Worker が続ける。
- `C3DINER_HUB_PORT` を付けて起動した Worker のフックは、そのポートの Hub に届く。

まだ確かめていないのは、auto mode の Worker で許可の確認がどのくらい Hub に届くか。

## これから

- **追加の指示**　完了した Worker へ Hub から次の指示を送る方法は、CLI に公式の入口がない。必要になったら、Stop フックで次の指示を待つ案や Channels を比べる。
- **資料のレビュー**　[visual-review](../plugins/c3diner/skills/visual-review/SKILL.md) の HTML ([サンプル](../examples/hub-flow-r1.html)) を Hub から開き、コメントを送る。設計の承認と操作の許可は分けたままにする。
- **経過**　サブエージェントやツールの実行の流れを時間軸で見る。可視化だけのための定期報告を Worker に求めない。

Hub の起動は C3 Diner の利用条件にしない。Hub がなくても、すべてのスキルとエージェントは [README](../README.md) の手順で使える。
