// Hub とフックの中継 (relay.sh) を、偽の claude コマンドでつないで確かめる。
import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startHub } from "./server";

const ROOT = resolve(import.meta.dir, "..");
const RELAY = join(ROOT, "plugins/c3diner/hooks/relay.sh");
const folder = mkdtempSync(join(tmpdir(), "c3diner hub "));
const stub = join(folder, "claude");
const SESSION = "11111111-2222-3333-4444-555555555555";
// attach では画面を出して1行読み、打ち込まれたものを FAKE_TYPED に残す。ほかは claude agents の代わり。
writeFileSync(
  stub,
  `#!/bin/sh
if [ "$1" = attach ]; then
  printf '%s\\n' "$FAKE_SCREEN"
  IFS= read -r line
  printf '%s' "$line" > "$FAKE_TYPED"
  sleep 5
  exit 0
fi
echo '[{"kind":"background","id":"job1","state":"working","sessionId":"${SESSION}"},{"kind":"interactive"}]'
`,
);
chmodSync(stub, 0o700);
mkdirSync(join(folder, "projects/-work"), { recursive: true });
writeFileSync(
  join(folder, `projects/-work/${SESSION}.jsonl`),
  [
    { type: "user", message: { role: "user", content: "README を読んで" } },
    { type: "user", isMeta: true, message: { role: "user", content: "内部のメモ" } },
    { type: "assistant", message: { content: [{ type: "text", text: "読みます" }, { type: "tool_use", name: "Read", input: { file_path: "README.md" } }] } },
    { type: "user", message: { role: "user", content: [{ type: "tool_result", content: "..." }] } },
    { type: "assistant", isSidechain: true, message: { content: [{ type: "text", text: "サブエージェント" }] } },
  ]
    .map((e) => JSON.stringify(e))
    .join("\n") + '\n{"type":"assist',
);

const hub = startHub({ port: 0, claude: stub, projects: join(folder, "projects") });
const base = `http://127.0.0.1:${hub.port}`;
afterAll(() => {
  hub.stop(true);
  rmSync(folder, { recursive: true, force: true });
});

function relay(hook: object, options: { job?: boolean; port?: number } = {}) {
  const env: Record<string, string> = {
    PATH: process.env.PATH!,
    C3DINER_HUB_PORT: String(options.port ?? hub.port),
  };
  if (options.job !== false) env.CLAUDE_JOB_DIR = join(folder, "jobs/job1");
  const proc = Bun.spawn(["sh", RELAY], { stdin: Buffer.from(JSON.stringify(hook)), stdout: "pipe", env });
  return {
    proc,
    output: (async () => {
      const out = await new Response(proc.stdout).text();
      return { code: await proc.exited, out };
    })(),
  };
}

const ui = { "X-C3diner-Hub": "1" };
const state = () => fetch(`${base}/api/state`, { headers: ui }).then((r) => r.json());
const answer = (body: object, headers: Record<string, string> = {}) =>
  fetch(`${base}/api/answer`, {
    method: "POST",
    headers: { ...ui, "Content-Type": "application/json", Origin: base, ...headers },
    body: JSON.stringify(body),
  });

async function waitPending(count = 1) {
  for (let i = 0; i < 100; i++) {
    const s = await state();
    if (s.pending.length === count) return s;
    await Bun.sleep(50);
  }
  throw new Error(`pending が ${count} 件になりませんでした`);
}

const question = {
  question: "どちら？",
  header: "方式",
  multiSelect: false,
  options: [{ label: "A" }, { label: "B" }],
};
const ask = { hook_event_name: "PreToolUse", tool_name: "AskUserQuestion", tool_input: { questions: [question] }, cwd: folder };
const bash = { hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "rm -rf build" }, cwd: folder };

test("hooks.json は relay.sh だけを呼ぶ", () => {
  const { hooks } = JSON.parse(readFileSync(join(ROOT, "plugins/c3diner/hooks/hooks.json"), "utf8"));
  expect(Object.keys(hooks).sort()).toEqual(["PermissionRequest", "PreToolUse"]);
  for (const entries of Object.values(hooks) as any[])
    for (const entry of entries) for (const h of entry.hooks) expect(h.command).toContain("hooks/relay.sh");
});

test("画面とほかのページからの要求", async () => {
  const page = await fetch(base + "/");
  expect(await page.text()).toContain('<div id="root">');
  expect((await fetch(`${base}/api/state`)).status).toBe(403);
  expect((await fetch(`${base}/api/state`, { headers: { ...ui, Host: "evil.example" } })).status).toBe(403);
  const hook = await fetch(`${base}/hook`, {
    method: "POST",
    headers: { Origin: "http://evil.example", "X-C3diner-Job": "job1" },
    body: JSON.stringify(ask),
  });
  expect(hook.status).toBe(403);
});

test("質問に答える", async () => {
  const { output } = relay(ask);
  const s = await waitPending();
  expect(s.sessions.map((x: any) => x.id)).toEqual(["job1"]);
  const [item] = s.pending;
  expect([item.job, item.kind]).toEqual(["job1", "question"]);
  const body = { id: item.id, action: "answer", answers: { "どちら？": "B" } };
  expect((await answer(body, { Origin: "http://evil.example" })).status).toBe(403);
  expect((await answer({ ...body, answers: {} })).status).toBe(400);
  expect((await waitPending()).pending).toHaveLength(1);
  expect((await answer(body)).status).toBe(200);
  const { code, out } = await output;
  expect(code).toBe(0);
  const result = JSON.parse(out).hookSpecificOutput;
  expect(result.permissionDecision).toBe("allow");
  expect(result.updatedInput).toEqual({ questions: [question], answers: { "どちら？": "B" } });
  expect((await answer(body)).status).toBe(409);
});

test("許可と拒否", async () => {
  for (const action of ["allow", "deny"]) {
    const { output } = relay(bash);
    const [item] = (await waitPending()).pending;
    expect((await answer({ id: item.id, action: "terminal" })).status).toBe(400);
    expect((await answer({ id: item.id, action, message: "不要" })).status).toBe(200);
    const decision = JSON.parse((await output).out).hookSpecificOutput.decision;
    expect(decision.behavior).toBe(action);
    if (action === "deny") expect(decision.message).toBe("不要");
  }
});

test("フックが止まったら一覧から外す", async () => {
  const { proc } = relay(bash);
  await waitPending();
  // Claude Code がフックを打ち切る場面。relay.sh の子の curl ごと止める。
  Bun.spawnSync(["pkill", "-P", String(proc.pid)]);
  proc.kill();
  await waitPending(0);
});

test("Hub が受け持たないときは何も返さない", async () => {
  expect((await relay(bash, { job: false }).output).out).toBe("");
  expect((await relay({ ...ask, tool_name: "Bash" }).output).out).toBe("");
  expect((await relay({ ...bash, tool_name: "AskUserQuestion" }).output).out).toBe("");
  const closed = Bun.serve({ port: 0, fetch: () => new Response("") });
  const port = closed.port;
  closed.stop(true);
  expect(await relay(bash, { port }).output).toEqual({ code: 0, out: "" });
});

const send = (body: object, headers: Record<string, string> = {}) =>
  fetch(`${base}/api/send`, {
    method: "POST",
    headers: { ...ui, "Content-Type": "application/json", Origin: base, ...headers },
    body: JSON.stringify(body),
  });

test("会話記録を吹き出しにする", async () => {
  const res = await fetch(`${base}/api/transcript?id=job1`, { headers: ui });
  expect((await res.json()).bubbles.map((b: any) => [b.role, b.text])).toEqual([
    ["user", "README を読んで"],
    ["assistant", "読みます"],
    ["tool", "Read: README.md"],
  ]);
  expect((await fetch(`${base}/api/transcript?id=job1`)).status).toBe(403);
});

test("右ペインの本文を attach に打ち込む", async () => {
  const typed = join(folder, "typed.txt");
  process.env.FAKE_TYPED = typed;
  process.env.FAKE_SCREEN = "❯ ";
  expect((await send({ id: "job1", text: "続けて" }, { Origin: "http://evil.example" })).status).toBe(403);
  for (const text of ["/clear", "  !rm -rf build", "   "]) expect((await send({ id: "job1", text })).status).toBe(400);
  expect((await send({ id: "nobody", text: "続けて" })).status).toBe(404);
  expect(existsSync(typed)).toBe(false);

  const res = await send({ id: "job1", text: "続けて" });
  expect(res.status).toBe(200);
  expect(readFileSync(typed, "utf8")).toBe("\x1b[200~続けて\x1b[201~");
  rmSync(typed);

  // 確認の画面が開いていたら打ち込まない
  process.env.FAKE_SCREEN = "Enter to select · ↑/↓ to navigate · Esc to cancel";
  expect((await send({ id: "job1", text: "続けて" })).status).toBe(409);
  await Bun.sleep(300);
  expect(existsSync(typed)).toBe(false);

  // Hub が質問を預かっている間は送らない
  process.env.FAKE_SCREEN = "❯ ";
  const { output } = relay(ask);
  const [item] = (await waitPending()).pending;
  expect((await send({ id: "job1", text: "続けて" })).status).toBe(409);
  await answer({ id: item.id, action: "answer", answers: { "どちら？": "A" } });
  await output;
});
