import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type { Answer, Pending, Question, Session } from "./server";
import type { Bubble } from "./chat";

type State = { sessions: Session[]; pending: Pending[]; error: string | null };

const HEADERS = { "X-C3diner-Hub": "1" };

async function send(body: Answer): Promise<string | null> {
  try {
    const res = await fetch("/api/answer", {
      method: "POST",
      headers: { ...HEADERS, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (res.ok) return null;
    const data = await res.json().catch(() => ({}));
    return data.error ?? "送れませんでした";
  } catch {
    return "送れませんでした。Hub が動いているか確認してください。";
  }
}

function useAnswer(onDone: () => void) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async (body: Answer) => {
    setBusy(true);
    setError("");
    const failure = await send(body);
    setBusy(false);
    if (failure) setError(failure);
    else onDone();
  };
  return { error, busy, submit };
}

function QuestionForm({ item, onDone }: { item: Pending; onDone: () => void }) {
  const questions = (item.input.questions ?? []) as Question[];
  // 質問ごとに、選んだ選択肢と「その他」の文
  const [picked, setPicked] = useState<string[][]>(questions.map(() => []));
  const [other, setOther] = useState<string[]>(questions.map(() => ""));
  const { error, busy, submit } = useAnswer(onDone);
  const OTHER = "\u0000other";

  const toggle = (i: number, label: string, multi: boolean) =>
    setPicked((all) =>
      all.map((p, j) =>
        j !== i ? p : multi ? (p.includes(label) ? p.filter((x) => x !== label) : [...p, label]) : [label],
      ),
    );

  const answers = Object.fromEntries(
    questions.map((q, i) => [
      q.question,
      picked[i]
        .map((label) => (label === OTHER ? other[i].trim() : label))
        .filter(Boolean)
        .join(", "),
    ]),
  );

  return (
    <>
      {questions.map((q, i) => {
        const type = q.multiSelect ? "checkbox" : "radio";
        const name = `q${item.id}-${i}`;
        return (
          <div className="q" key={i}>
            <b>
              {q.header ? `[${q.header}] ` : ""}
              {q.question}
            </b>
            {(q.options ?? []).map((opt) => (
              <label key={opt.label}>
                <input
                  type={type}
                  name={name}
                  checked={picked[i].includes(opt.label)}
                  onChange={() => toggle(i, opt.label, !!q.multiSelect)}
                />{" "}
                {opt.label}
                <span className="desc">{opt.description}</span>
              </label>
            ))}
            <label>
              <input
                type={type}
                name={name}
                checked={picked[i].includes(OTHER)}
                onChange={() => toggle(i, OTHER, !!q.multiSelect)}
              />{" "}
              その他:{" "}
              <input
                type="text"
                placeholder="その他 (自由に書く)"
                value={other[i]}
                onChange={(e) => {
                  const text = e.target.value;
                  setOther((all) => all.map((t, j) => (j === i ? text : t)));
                  if (text && !picked[i].includes(OTHER)) toggle(i, OTHER, !!q.multiSelect);
                }}
              />
            </label>
          </div>
        );
      })}
      <div>
        <button disabled={busy} onClick={() => submit({ id: item.id, action: "answer", answers })}>
          答える
        </button>
      </div>
      <p className="error">{error}</p>
    </>
  );
}

function PermissionForm({ item, onDone }: { item: Pending; onDone: () => void }) {
  const [reason, setReason] = useState("");
  const { error, busy, submit } = useAnswer(onDone);
  const description = item.input.description;
  return (
    <>
      {typeof description === "string" && <p>{description}</p>}
      <pre>{JSON.stringify(item.input, null, 2)}</pre>
      <input
        type="text"
        placeholder="拒否の理由 (任意。Claude に伝わる)"
        value={reason}
        onChange={(e) => setReason(e.target.value)}
      />
      <div>
        <button disabled={busy} onClick={() => submit({ id: item.id, action: "allow" })}>
          今回だけ許可
        </button>
        <button disabled={busy} onClick={() => submit({ id: item.id, action: "deny", message: reason })}>
          拒否
        </button>
      </div>
      <p className="error">{error}</p>
    </>
  );
}

function PendingCard({ item, sessions, onDone }: { item: Pending; sessions: Session[]; onDone: () => void }) {
  const session = sessions.find((s) => s.id === item.job);
  const who = `${session?.name ? session.name + " " : ""}(${item.job})`;
  return (
    <div className={`card ${item.kind}`}>
      <b>{item.kind === "question" ? "質問" : `許可の確認: ${item.tool}`}</b>
      <div className="meta">
        {who} · {item.cwd} · {new Date(item.since).toLocaleTimeString()}
      </div>
      {item.kind === "question" ? (
        <QuestionForm item={item} onDone={onDone} />
      ) : (
        <PermissionForm item={item} onDone={onDone} />
      )}
      <p className="meta">
        端末で答えるときは claude attach {item.job} で入り、Esc で止めてから返事を書く。止めるまでは、ここでも答えられる。
      </p>
    </div>
  );
}

function ChatPane({ session, waiting, onClose }: { session: Session; waiting?: Pending["kind"]; onClose: () => void }) {
  const [bubbles, setBubbles] = useState<Bubble[]>([]);
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const id = session.id ?? "";

  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const res = await fetch(`/api/transcript?id=${encodeURIComponent(id)}`, { headers: HEADERS });
        const data = await res.json();
        if (alive) setBubbles(data.bubbles ?? []);
      } catch {}
    };
    load();
    const timer = setInterval(load, 2000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [id]);

  useEffect(() => {
    list.current?.scrollTo({ top: list.current.scrollHeight });
  }, [bubbles.length]);

  const submit = async () => {
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/send", {
        method: "POST",
        headers: { ...HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ id, text }),
      });
      if (res.ok) setText("");
      else setError((await res.json().catch(() => ({}))).error ?? "送れませんでした");
    } catch {
      setError("送れませんでした。Hub が動いているか確認してください。");
    }
    setBusy(false);
  };

  return (
    <aside className="chat">
      <div className="chat-head">
        <b>{session.name ?? id}</b> <span className="meta">{id} · {session.state}</span>
        <button onClick={onClose}>閉じる</button>
      </div>
      <div className="bubbles" ref={list}>
        {bubbles.length === 0 && <p className="empty">まだ会話がありません。</p>}
        {bubbles.map((b, i) => (
          <div key={i} className={`bubble ${b.role}`}>
            {b.text}
          </div>
        ))}
      </div>
      <textarea
        value={text}
        placeholder={waiting ? "左のカードで答えてください" : "この担当に送る (Ctrl+Enter で送る)"}
        disabled={!!waiting}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && !busy && text.trim()) submit();
        }}
      />
      <div>
        <button disabled={busy || !!waiting || !text.trim()} onClick={submit}>
          {busy ? "送っています" : "送る"}
        </button>
        <span className="meta"> 書いた本文だけを、見えない attach に打ち込みます。作業中でも送れます。</span>
      </div>
      <p className="error">{error}</p>
    </aside>
  );
}

function SessionRow({ session, waiting, onOpen }: { session: Session; waiting?: Pending["kind"]; onOpen: () => void }) {
  // Hub が答えを預かっている間、claude agents では working に見えるので、Hub 側で待ちを示す。
  const state = waiting ? "blocked" : (session.state ?? session.status ?? "");
  const detail = waiting
    ? ` (Hub で${waiting === "question" ? "質問" : "許可"}を待っています)`
    : session.waitingFor
      ? ` (${session.waitingFor})`
      : "";
  const command = `claude attach ${session.id}`;
  return (
    <tr>
      <td>
        {session.name} <span className="meta">{session.id}</span>
      </td>
      <td className={`state-${state}`}>
        {state}
        {detail}
      </td>
      <td className="meta">{session.cwd}</td>
      <td>
        <button onClick={onOpen}>会話</button> <code>{command}</code>{" "}
        <button onClick={() => navigator.clipboard.writeText(command)}>コピー</button>
      </td>
    </tr>
  );
}

function App() {
  const [state, setState] = useState<State>({ sessions: [], pending: [], error: null });
  const [status, setStatus] = useState("読み込み中");
  const [open, setOpen] = useState<string | null>(null);

  const refresh = async () => {
    try {
      const res = await fetch("/api/state", { headers: HEADERS });
      setState(await res.json());
      setStatus(`更新 ${new Date().toLocaleTimeString()}`);
    } catch {
      setStatus("Hub に接続できません");
    }
  };

  useEffect(() => {
    refresh();
    const timer = setInterval(refresh, 2000);
    return () => clearInterval(timer);
  }, []);

  const waiting = new Map(state.pending.map((p) => [p.job, p.kind]));
  const chat = state.sessions.find((s) => s.id === open);
  const sessions = [...state.sessions].sort((a, b) => +waiting.has(b.id ?? "") - +waiting.has(a.id ?? ""));

  return (
    <>
      <header>
        <h1>C3 Diner Hub</h1>
        <span>{status}</span>
      </header>
      <div className="layout">
      <main>
        <h2>あなたの番</h2>
        {state.pending.length === 0 && <p className="empty">待っている確認はありません。</p>}
        {state.pending.map((item) => (
          <PendingCard key={item.id} item={item} sessions={state.sessions} onDone={refresh} />
        ))}
        <h2>担当</h2>
        <p className="error">{state.error}</p>
        <table>
          <thead>
            <tr>
              <th>名前</th>
              <th>状態</th>
              <th>場所</th>
              <th>参加</th>
            </tr>
          </thead>
          <tbody>
            {sessions.map((s) => (
              <SessionRow key={s.id} session={s} waiting={waiting.get(s.id ?? "")} onOpen={() => setOpen(s.id ?? null)} />
            ))}
            {sessions.length === 0 && (
              <tr>
                <td className="empty" colSpan={4}>
                  バックグラウンドの担当はいません。
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </main>
      {chat && <ChatPane key={chat.id} session={chat} waiting={waiting.get(chat.id ?? "")} onClose={() => setOpen(null)} />}
      </div>
    </>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
