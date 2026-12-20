// C3 Diner Hub: バックグラウンドの Worker の状態を一覧し、質問と許可の確認にブラウザから答える。
//
//   bun server.ts [--port 8765] [--cwd PATH]
//
// 127.0.0.1 でだけ待ち受ける。答えは relay.sh (プラグインのフック) が待っている個別の確認にだけ届く。
import { parseArgs } from "node:util";
import page from "./index.html";
import { checkText, findTranscript, parseTranscript, sendViaAttach } from "./chat";

// relay.sh の待ち時間とフックの timeout より短くし、Hub が答えを返す前に相手が消えないようにする。
export const HOLD_MS = 50 * 60 * 1000;
const AGENTS_CACHE_MS = 3000;

export type Question = {
  question: string;
  header?: string;
  multiSelect?: boolean;
  options?: { label: string; description?: string }[];
};

export type Pending = {
  id: string;
  job: string;
  kind: "question" | "permission";
  tool: string;
  input: Record<string, unknown>;
  cwd?: string;
  since: number;
};

export type Session = {
  id?: string;
  sessionId?: string;
  pid?: number;
  name?: string;
  kind?: string;
  state?: string;
  status?: string;
  waitingFor?: string;
  cwd?: string;
};

export type Answer = {
  id: string;
  action: "answer" | "allow" | "deny";
  answers?: Record<string, string>;
  message?: string;
};

type Waiting = Pending & { resolve: (reply: object | null) => void };

// フックの JSON を作る。形が誤っていれば例外を投げ、確認は一覧に残す。
export function buildReply(item: Pending, answer: Answer): object {
  if (item.kind === "question") {
    if (answer.action !== "answer") throw new Error("答えを選んでください");
    const questions = ((item.input.questions ?? []) as Question[]).map((q) => q.question);
    const answers = answer.answers ?? {};
    const keys = Object.keys(answers);
    if (
      keys.length !== questions.length ||
      !questions.every((q) => typeof answers[q] === "string" && answers[q].trim() !== "")
    ) {
      throw new Error("すべての質問に答えてください");
    }
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "allow",
        updatedInput: { ...item.input, answers },
      },
    };
  }
  let decision;
  if (answer.action === "allow") decision = { behavior: "allow" };
  else if (answer.action === "deny")
    decision = { behavior: "deny", message: answer.message?.trim() || "Hub で拒否されました" };
  else throw new Error("許可か拒否を選んでください");
  return { hookSpecificOutput: { hookEventName: "PermissionRequest", decision } };
}

// Hub が受け持つ確認か。ほかは空の応答で、いつもの確認に進める。
function kindOf(hook: any): Pending["kind"] | null {
  const event = hook?.hook_event_name;
  const tool = hook?.tool_name;
  if (event === "PreToolUse" && tool === "AskUserQuestion") return "question";
  if (event === "PermissionRequest" && tool !== "AskUserQuestion" && tool !== "ExitPlanMode")
    return "permission";
  return null;
}

export function startHub(options: { port: number; cwd?: string; claude?: string; projects?: string }) {
  const claude = options.claude ?? "claude";
  const sending = new Set<string>();
  const pending = new Map<string, Waiting>();
  let nextId = 1;
  let agents: { at: number; sessions: Session[]; error: string | null } = {
    at: 0,
    sessions: [],
    error: null,
  };

  async function sessions() {
    if (Date.now() - agents.at < AGENTS_CACHE_MS) return agents;
    const command = [claude, "agents", "--json", "--all"];
    if (options.cwd) command.push("--cwd", options.cwd);
    try {
      const proc = Bun.spawn(command, { stdout: "pipe", stderr: "pipe", timeout: 15000 });
      const [out, err, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      if (code !== 0) throw new Error(err.trim() || `exit ${code}`);
      const list = (JSON.parse(out) as Session[]).filter((s) => s.kind === "background");
      agents = { at: Date.now(), sessions: list, error: null };
    } catch (e) {
      agents = { ...agents, at: Date.now(), error: `claude agents を読めませんでした: ${e}` };
    }
    return agents;
  }

  function hold(req: Request, job: string, hook: any): Promise<Response> {
    const kind = kindOf(hook);
    if (!kind) return Promise.resolve(new Response(""));
    const id = String(nextId++);
    return new Promise((done) => {
      const finish = (reply: object | null) => {
        clearTimeout(timer);
        pending.delete(id);
        done(new Response(reply ? JSON.stringify(reply) : ""));
      };
      const timer = setTimeout(() => finish(null), HOLD_MS);
      // フックの打ち切りやセッションの停止で相手が消えたら、一覧から外す。
      req.signal.addEventListener("abort", () => finish(null));
      pending.set(id, {
        id,
        job,
        kind,
        tool: String(hook.tool_name),
        input: hook.tool_input ?? {},
        cwd: hook.cwd,
        since: Date.now(),
        resolve: finish,
      });
    });
  }

  const local = (req: Request, server: { port?: number }) =>
    [`127.0.0.1:${server.port}`, `localhost:${server.port}`].includes(req.headers.get("host") ?? "");
  const forbidden = () => new Response("forbidden", { status: 403 });
  // 画面から書き込む要求: 同じ Origin と独自ヘッダーと JSON を求める
  const fromPage = (req: Request, server: { port?: number }) => {
    const origin = req.headers.get("origin");
    return (
      local(req, server) &&
      (origin === `http://127.0.0.1:${server.port}` || origin === `http://localhost:${server.port}`) &&
      req.headers.get("x-c3diner-hub") === "1" &&
      req.headers.get("content-type") === "application/json"
    );
  };
  const findSession = async (id: string) => (await sessions()).sessions.find((s) => s.id === id);

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: options.port,
    idleTimeout: 0, // フックからの接続は答えが出るまで開いたままにする
    development: false,
    routes: {
      "/": page,
      "/hook": {
        async POST(req, server) {
          // relay.sh だけが使う。ブラウザからの送信は Origin が付くので断る。
          const job = req.headers.get("x-c3diner-job");
          if (!local(req, server) || req.headers.has("origin") || !job) return forbidden();
          let hook;
          try {
            hook = await req.json();
          } catch {
            return new Response("bad request", { status: 400 });
          }
          return hold(req, job, hook);
        },
      },
      "/api/state": {
        async GET(req, server) {
          // 独自ヘッダーを求めることで、ほかの Web ページからの読み取りを断る。
          if (!local(req, server) || req.headers.get("x-c3diner-hub") !== "1") return forbidden();
          const { sessions: list, error } = await sessions();
          const items = [...pending.values()].map(({ resolve, ...item }) => item);
          return Response.json({ sessions: list, error, pending: items });
        },
      },
      "/api/transcript": {
        async GET(req, server) {
          if (!local(req, server) || req.headers.get("x-c3diner-hub") !== "1") return forbidden();
          const session = await findSession(new URL(req.url).searchParams.get("id") ?? "");
          if (!session?.sessionId) return Response.json({ error: "担当が見つかりません" }, { status: 404 });
          const path = await findTranscript(session.sessionId, options.projects);
          if (!path) return Response.json({ bubbles: [] });
          return Response.json({ bubbles: parseTranscript(await Bun.file(path).text()) });
        },
      },
      "/api/send": {
        async POST(req, server) {
          if (!fromPage(req, server)) return forbidden();
          let body: { id?: string; text?: string };
          try {
            body = await req.json();
          } catch {
            return Response.json({ error: "形式が正しくありません" }, { status: 400 });
          }
          const id = String(body?.id ?? "");
          const text = String(body?.text ?? "");
          const invalid = checkText(text);
          if (invalid) return Response.json({ error: invalid }, { status: 400 });
          const session = await findSession(id);
          if (!session) return Response.json({ error: "担当が見つかりません" }, { status: 404 });
          if ([...pending.values()].some((p) => p.job === id) || session.status === "waiting")
            return Response.json({ error: "質問か許可の確認を待っています。カードか claude attach で答えてください" }, { status: 409 });
          if (sending.has(id)) return Response.json({ error: "前の送信がまだ終わっていません" }, { status: 409 });
          sending.add(id);
          try {
            const failure = await sendViaAttach({ claude, id, cwd: session.cwd, text });
            if (failure) return Response.json({ error: failure }, { status: 409 });
            return Response.json({ ok: true });
          } catch (e) {
            return Response.json({ error: `attach を開けませんでした: ${e}` }, { status: 500 });
          } finally {
            sending.delete(id);
          }
        },
      },
      "/api/answer": {
        async POST(req, server) {
          if (!fromPage(req, server)) return forbidden();
          let answer: Answer;
          try {
            answer = await req.json();
          } catch {
            return Response.json({ error: "形式が正しくありません" }, { status: 400 });
          }
          const item = pending.get(String(answer?.id));
          if (!item) return Response.json({ error: "この確認はもう終わっています" }, { status: 409 });
          let reply;
          try {
            reply = buildReply(item, answer);
          } catch (e) {
            return Response.json({ error: (e as Error).message }, { status: 400 });
          }
          item.resolve(reply);
          return Response.json({ ok: true });
        },
      },
    },
    fetch(req, server) {
      if (!local(req, server)) return forbidden();
      return new Response("not found", { status: 404 });
    },
  });
  return server;
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      port: { type: "string", default: process.env.C3DINER_HUB_PORT ?? "8765" },
      cwd: { type: "string" },
      claude: { type: "string" },
    },
  });
  const server = startHub({ port: Number(values.port), cwd: values.cwd, claude: values.claude });
  console.log(`C3 Diner Hub: http://127.0.0.1:${server.port}/  (止めるときは Ctrl+C)`);
}
