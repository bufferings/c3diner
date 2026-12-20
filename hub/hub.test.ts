// Hub とフックの中継 (relay.sh) を、偽の claude コマンドでつないで確かめる。
import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startHub } from "./server";

const ROOT = resolve(import.meta.dir, "..");
const RELAY = join(ROOT, "plugins/c3diner/hooks/relay.sh");
const folder = mkdtempSync(join(tmpdir(), "c3diner hub "));
const stub = join(folder, "claude");
writeFileSync(stub, `#!/bin/sh\necho '[{"kind":"background","id":"job1","state":"working"},{"kind":"interactive"}]'\n`);
chmodSync(stub, 0o700);

const hub = startHub({ port: 0, claude: stub });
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
