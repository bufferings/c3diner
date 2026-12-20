# C3 Diner

Claude Code と一緒に仕事をする中で、繰り返し役に立った考え方や手順を小さなスキルにしていく、個人の実験場です。
名前の **C3** は、Shiiba をもじった呼び名の **cba** と、**Claude Code** の3つの C から取りました。

ふだんの会話で一つだけ使えます。まとまった仕事は独立した Worker に任せ、必要なときにその会話に参加できます。

## 使い始める

GitHub からマーケットプレイスを登録し、プラグインをインストールします。一度入れれば、どのプロジェクトのフォルダで起動しても使えます。

```sh
claude plugin marketplace add bufferings/c3diner
claude plugin install c3diner@c3diner
```

更新を取り込むときは `claude plugin marketplace update c3diner` を実行します。
このリポジトリでスキルを直しながら試すときは、末尾の「C3 Diner を育てる」の手順を使います。

## 最初の一回

使いたいプロジェクトのフォルダで `claude` を起動し、入力欄で例えば次のように頼んでください。

```text
/c3diner:principle-simplicity 月に数冊の読書メモを、書名で探せるようにしたい。最初から検索用の DB を用意する？
```

今の用途を満たす方法と、どんな要求が出てきたら判断を変えるかを確認します。Router や専用の保存先は不要です。

## C3 Diner Skills

### 判断に迷ったとき

原則を一つずつ `principle-` で始まるスキルにしています。その場で必要なものを選べます。

| こんなとき | スキル |
| --- | --- |
| この仕組みは今から必要だろうか | [principle-simplicity](plugins/c3diner/skills/principle-simplicity/SKILL.md) |
| その結論は何を根拠に言えるのか | [principle-evidence](plugins/c3diner/skills/principle-evidence/SKILL.md) |
| どちらを選ぶか。何が変われば判断も変わるか | [principle-tradeoffs](plugins/c3diner/skills/principle-tradeoffs/SKILL.md) |
| 最初にどこまで変えれば試せるか | [principle-small-changes](plugins/c3diner/skills/principle-small-changes/SKILL.md) |

### 仕事を進めるとき

| こんなとき | スキル |
| --- | --- |
| 一件の仕事をバックグラウンドで任せたい | [delegation](plugins/c3diner/skills/delegation/SKILL.md) |
| 並行作業で変更がぶつからないようにしたい | [worktree](plugins/c3diner/skills/worktree/SKILL.md) |
| 結果が依頼に応えているか確かめたい | [verification](plugins/c3diner/skills/verification/SKILL.md) |
| 図を見ながら設計の相談やレビューをしたい | [visual-review](plugins/c3diner/skills/visual-review/SKILL.md) |
| 以前の判断を調べたい、今回の学びや C3 Diner への気づきを残したい | [knowledge](plugins/c3diner/skills/knowledge/SKILL.md) |

## 図を見ながら話す

このリポジトリの [設計レビューの例](examples/hub-flow-r1.html) を手元のブラウザで開いてください。下の依頼はリポジトリのルートで起動した場合の例です。ほかのプロジェクトから試すときは、パスをクローン先の絶対パスに置き換えます。図の破線には `reply-route`、確認したい判断には `fallback` という ID が付いています。次のように複数のコメントを一度に渡せます。

```text
/c3diner:visual-review examples/hub-flow-r1.html を読んで、次の2点に答えてください。今回は説明だけで、ファイルの変更は不要です。
hub-flow r1 / Comment
#reply-route 送信先が途中で終了したら、どう検出する？
#fallback 返信の下書きを残すと、どんな問題がある？
```

改訂を頼むときは `Request changes`、特定の版の方針に合意するときは `Approve` を使えます。旧版を残し、同じ意味の要素には同じ ID を引き継ぎます。設計の承認は、その後に発生する操作の実行許可とは別です。

## 仕事を任せる

[Router](plugins/c3diner/agents/router.md) は複数の依頼を受けられる窓口です。一件ずつ独立した Claude Code セッションの [Worker](plugins/c3diner/agents/worker.md) に渡します。Worker が進め方を選び、必要に応じてサブエージェントを使います。

```sh
claude --agent c3diner:router
```

```text
このリポジトリの README とスキルの説明に食い違いがないか、Worker 一人に確認を任せてください。変更せず、根拠のファイル名と一緒に結果を返してください。
```

通常のセッションから `/c3diner:delegation` で直接任せることもできます。委譲には `--bg` と `claude agents` の使える Claude Code が必要です。対象のフォルダは事前に開いて信頼を確認してください。各 Worker は Claude Code の利用枠を使います。

- `claude agents` で一覧を見て、目的の Worker の会話に参加できます。
- `claude agents --json --all --cwd "$PWD"` で、このフォルダの担当の短い ID と状態を照合できます。`--cwd` がないと別のプロジェクトのセッションも並びます。
- Worker が質問すると `blocked` になります。`done` は直近の応答が終わった印です。返事が「完了」か「中断」かを読み、成果は差分で確かめます。
- `claude logs ID` で直近の出力を確認できます。`ID` は実際の短い ID に置き換えます。

Worker は起動したフォルダで直接編集します。同じリポジトリで複数の Worker に編集させるときは、依頼で worktree を分けるよう頼むか、順番に任せます。作業場所が変わった場合に備え、未コミットの変更を回収する前にセッションを削除しないでください。

## 資料とメモの置き場所

保存先はその都度指定できます。いつも同じ場所を使う場合は、Claude Code の起動前に `C3DINER_HOME` を設定します。既存の資料やメモを使う場合は、それらを保管しているディレクトリを指定してください。新しく作る場合の例です。

```sh
export C3DINER_HOME="$HOME/.c3diner"
mkdir -p "$C3DINER_HOME/artifacts" "$C3DINER_HOME/knowledge"
claude
```

```text
/c3diner:visual-review 読書メモを「一冊一ファイル」と「一日一ファイル」で残す場合の違いを、同じ本を二日に分けて読む例で図解してください。
```

```text
/c3diner:knowledge 今回は一冊一ファイルにします。同じ本の前回のメモを探しやすくするためです。この判断を記録してください。
```

`artifacts/` に一枚で開ける HTML、`knowledge/` に記録を頼んだ Markdown を置きます。別のセッションからも保存先を参照できるかは、そのセッションで確認します。

## C3 Diner Hub

バックグラウンドの Worker の状態を一覧し、質問と許可の確認にブラウザから答えるローカルのページです。このリポジトリの `hub/` で [Bun](https://bun.sh) を使って起動し、表示された URL を開きます。

```sh
cd hub
bun install
bun server.ts
```

担当の「会話」を押すと右ペインに会話が出て、そこから本文を送れます。Hub を起動していないときは、これまでどおり `claude attach ID` で答えます。すべてのスキルとエージェントは Hub なしで使えます。仕組みと未確認の点は [docs/hub.md](docs/hub.md) にまとめました。

## C3 Diner を育てる

スキルを直しながら試すときは、このリポジトリのルートで起動します。`--plugin-dir` で読み込んだプラグインは今回のセッションだけで使われ、未 push の変更をそのまま試せます。ルートの [CLAUDE.md](CLAUDE.md) にある開発用のメモも読み込まれます。

```sh
claude --plugin-dir ./plugins/c3diner
```

使っている途中の気づきは、その場で本体を直さず Issue に残します。

```text
/c3diner:knowledge delegation で Worker の質問に気づけなかった。C3 Diner への気づきとして残してください。
```

育てるセッションでは、溜まった Issue を読んでスキルの修正を PR にします。取り込むかはマージで決めます。

インストールした状態での動きを push 前に確かめたいときは、手元のリポジトリをマーケットプレイスとして登録します。

```sh
claude plugin marketplace add "$PWD"
claude plugin install c3diner@c3diner
```

GitHub から登録したマーケットプレイスと名前が同じ `c3diner` なので、先に `claude plugin marketplace remove c3diner` で外しておきます。試し終えたら GitHub から登録し直します。

### 変更を確かめる

```sh
bun test
claude plugin validate .
claude plugin validate ./plugins/c3diner
```

最初のコマンドはリポジトリのルートで実行します。Hub のテストも含むので、先に `hub/` で `bun install` しておきます。委譲先をテスト用のコマンドに置き換え、Hub は空いているポートで一時的に起動するので、Claude Code は起動しません。残りは Claude Code の公式バリデーターです。

実際のセッションでは、最初の例で原則を一つだけ呼べること、図への質問で元のファイルが変わらないこと、委譲で別の Worker が一件だけ起動することを確認します。Hub を直したときは、Hub を起動してから質問する Worker を一人任せ、Hub で答えると Worker が続きを進めることを確かめます。

[スキル](https://code.claude.com/docs/en/skills) · [プラグイン](https://code.claude.com/docs/en/plugins/create) · [エージェント](https://code.claude.com/docs/en/sub-agents) · [バックグラウンド実行](https://code.claude.com/docs/en/agent-view)
