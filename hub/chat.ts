// 右ペインのチャット: 会話記録を吹き出しにし、本人が書いた本文を見えない attach に打ち込む。
import { homedir } from "node:os";
import { join } from "node:path";
import { Glob } from "bun";

export type Bubble = { role: "user" | "assistant" | "tool"; text: string; at?: string };

const configDir = () => process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");

// 会話記録は ~/.claude/projects/<フォルダ>/<sessionId>.jsonl にある。フォルダ名の付け方には頼らず探す。
export async function findTranscript(sessionId: string, root = join(configDir(), "projects")) {
  if (!/^[0-9a-f-]{36}$/.test(sessionId)) return null;
  for await (const path of new Glob(`*/${sessionId}.jsonl`).scan({ cwd: root, absolute: true })) return path;
  return null;
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b) => b?.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n");
}

function toolLine(block: any): string {
  const input = block.input ?? {};
  const detail = input.description ?? input.command ?? input.file_path ?? input.pattern ?? input.url ?? "";
  return `${block.name}${detail ? ": " + String(detail).split("\n")[0].slice(0, 160) : ""}`;
}

export function parseTranscript(source: string, limit = 200): Bubble[] {
  const bubbles: Bubble[] = [];
  for (const line of source.split("\n")) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue; // 書き込み途中の最後の行
    }
    if (entry.isSidechain || entry.isMeta) continue;
    const content = entry.message?.content;
    if (entry.type === "user") {
      const text = textOf(content).trim();
      // ツールの結果やコマンドの記録は吹き出しにしない
      if (text && !/^<(bash-|command-|local-command)/.test(text))
        bubbles.push({ role: "user", text, at: entry.timestamp });
    } else if (entry.type === "assistant" && Array.isArray(content)) {
      for (const block of content) {
        if (block?.type === "text" && block.text?.trim())
          bubbles.push({ role: "assistant", text: block.text.trim(), at: entry.timestamp });
        else if (block?.type === "tool_use") bubbles.push({ role: "tool", text: toolLine(block), at: entry.timestamp });
      }
    }
  }
  return bubbles.slice(-limit);
}

// 先頭の「!」はシェル、「/」はコマンドとして扱われるので、本文としては送らない。
export function checkText(text: string): string | null {
  if (!text.trim()) return "本文が空です";
  if (/^\s*[!/]/.test(text)) return "先頭が「!」か「/」だと、コマンドとして扱われます。先頭に文字を足してください";
  return null;
}

// 確認のダイアログなどが開いていると、打ち込んだ本文がそこに入ってしまう。
const DIALOG = /esc to (close|cancel)|enter to (confirm|select)|to navigate/i;
const strip = (s: string) => s.replace(/\x1b\[[0-9;?<>=]*[a-zA-Z~]/g, "").replace(/\x1b\][^\x07]*\x07/g, "");

export async function sendViaAttach(options: {
  claude: string;
  id: string;
  cwd?: string;
  text: string;
  quietMs?: number;
  maxWaitMs?: number;
}): Promise<string | null> {
  const { quietMs = 800, maxWaitMs = 15000 } = options;
  let screen = "";
  const proc = Bun.spawn([options.claude, "attach", options.id], {
    cwd: options.cwd,
    env: { ...process.env, TERM: "xterm-256color" },
    terminal: {
      cols: 120,
      rows: 40,
      data(_t, data) {
        screen += new TextDecoder().decode(data);
      },
    },
  });
  try {
    // 画面の描画が落ち着くまで待つ
    let last = -1;
    let stable = 0;
    for (let waited = 0; waited < maxWaitMs && stable < quietMs; waited += 100) {
      await Bun.sleep(100);
      stable = screen.length === last ? stable + 100 : 0;
      last = screen.length;
      if (proc.exitCode !== null) return "attach がすぐに終わりました。セッションの状態を確かめてください";
    }
    const tail = strip(screen).slice(-600);
    if (DIALOG.test(tail)) return "確認の画面が開いています。カードか claude attach で答えてください";
    // 貼り付けとして送り、Enter で確定する
    proc.terminal!.write(`\x1b[200~${options.text}\x1b[201~`);
    await Bun.sleep(300);
    proc.terminal!.write("\r");
    await Bun.sleep(1000);
    return null;
  } finally {
    proc.kill();
  }
}
