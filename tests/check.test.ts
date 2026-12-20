// リポジトリの整合性と Worker の起動引数を、Claude Code を使わずに確認する。
import { describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { Glob } from "bun";

const ROOT = resolve(import.meta.dir, "..");
const PLUGIN = join(ROOT, "plugins/c3diner");
const read = (path: string) => readFileSync(path, "utf8");
const files = (pattern: string, cwd: string) =>
  [...new Glob(pattern).scanSync({ cwd })].filter((p) => !p.includes("node_modules")).map((p) => join(cwd, p));

describe("C3 Diner", () => {
  test("manifest", () => {
    const market = JSON.parse(read(join(ROOT, ".claude-plugin/marketplace.json")));
    const plugin = JSON.parse(read(join(PLUGIN, ".claude-plugin/plugin.json")));
    expect(market.name).toBe("c3diner");
    expect(market.plugins).toHaveLength(1);
    const [entry] = market.plugins;
    expect(resolve(ROOT, entry.source)).toBe(PLUGIN);
    expect(entry.name).toBe(plugin.name);
    expect(plugin.name).toBe("c3diner");
  });

  test("components", () => {
    const skills = Object.fromEntries(
      files("skills/*/SKILL.md", PLUGIN).map((p) => [dirname(p).split("/").pop()!, p]),
    );
    const agents = Object.fromEntries(files("agents/*.md", PLUGIN).map((p) => [p.split("/").pop()!.slice(0, -3), p]));
    expect(new Set(Object.keys(agents))).toEqual(new Set(["router", "worker"]));
    expect(skills).not.toHaveProperty("principles");
    expect(Object.keys(skills).some((name) => name.startsWith("principle-"))).toBe(true);
    const readme = read(join(ROOT, "README.md"));
    for (const [name, path] of Object.entries({ ...agents, ...skills })) {
      const [, header, body] = read(path).split("---\n");
      expect(header.split("\n")).toContain(`name: ${name}`);
      expect(header).toMatch(/^description: \S/m);
      expect(body.trim()).not.toBe("");
      expect(readme).toContain(relative(ROOT, path));
    }
    const names = new Set([...Object.keys(skills), ...Object.keys(agents)]);
    for (const path of files("**/*.md", ROOT)) {
      const source = read(path);
      for (const [, target] of source.matchAll(/\]\(([^)]+)\)/g)) {
        if (!target.startsWith("https://")) expect(existsSync(join(dirname(path), target)), `${path} → ${target}`).toBe(true);
      }
      for (const [, name] of source.matchAll(/c3diner:([a-z0-9-]+)/g)) expect(names.has(name), `${path}: ${name}`).toBe(true);
    }
  });

  test("review example", async () => {
    const source = read(join(ROOT, "examples/hub-flow-r1.html"));
    const ids: string[] = [];
    const documents: [string | null, string | null][] = [];
    const active: string[] = [];
    const rewriter = new HTMLRewriter().on("*", {
      element(el) {
        const attrs = [...el.attributes].map(([k]) => k);
        const id = el.getAttribute("id");
        if (id !== null) ids.push(id);
        if (el.tagName === "main") documents.push([el.getAttribute("data-document"), el.getAttribute("data-revision")]);
        if (
          ["script", "iframe", "object", "embed", "form", "link"].includes(el.tagName) ||
          attrs.some((k) => k.startsWith("on") || ["href", "src", "xlink:href"].includes(k))
        )
          active.push(el.tagName);
      },
    });
    await rewriter.transform(new Response(source)).text();
    expect(documents).toEqual([["hub-flow", "1"]]);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain("reply-route");
    expect(ids).toContain("fallback");
    for (const [, ref] of source.matchAll(/url\(#([^)]+)\)/g)) expect(ids).toContain(ref);
    expect(active).toEqual([]);
    expect(source).toContain("default-src 'none'");
  });

  test("dispatch", () => {
    const folder = realpathSync(mkdtempSync(join(tmpdir(), "c3diner test ")));
    try {
      const plugin = join(folder, "テスト plugin");
      cpSync(PLUGIN, plugin, { recursive: true });
      const script = join(plugin, "skills/delegation/scripts/dispatch.sh");
      const stub = join(folder, "claude");
      writeFileSync(stub, '#!/bin/sh\nprintf "%s\\0" "$@"\nexit "$FAKE_STATUS"\n');
      chmodSync(stub, 0o700);
      const env = { PATH: `${folder}:/usr/bin:/bin` };
      const run = (args: string[], task: string, status = 0) =>
        Bun.spawnSync(["/bin/sh", script, ...args], {
          cwd: folder,
          stdin: Buffer.from(task),
          env: { ...env, FAKE_STATUS: String(status) },
        });

      const task = '調査 "本"\n$(touch unexpected) $HOME\n--help | echo';
      const result = run(["demo-1"], task);
      expect(result.exitCode).toBe(0);
      const args = result.stdout.toString().split("\0").slice(0, -1);
      expect(args.slice(0, -1)).toEqual(["--plugin-dir", plugin, "--bg", "--agent", "c3diner:worker", "--name", "demo-1"]);
      expect(args.at(-1)!.endsWith(task)).toBe(true);
      expect(existsSync(join(folder, "unexpected"))).toBe(false);
      for (const bad of [[], ["a", "b"], ["--bad"], ["a;ls"], [""]]) expect(run(bad, task).exitCode).toBe(2);
      expect(run(["demo"], " \t\n").exitCode).toBe(2);
      expect(run(["demo"], task, 9).exitCode).toBe(9);

      // claude --bg は標準入力も依頼文に足す。ファイルから渡しても二重にならないこと。
      writeFileSync(stub, '#!/bin/sh\ncat /dev/stdin > "$FAKE_STDIN"\n');
      const source = join(folder, "task.txt");
      const seen = join(folder, "stdin.txt");
      writeFileSync(source, task);
      const piped = Bun.spawnSync(["/bin/sh", "-c", `sh "$0" demo < "$1"`, script, source], {
        cwd: folder,
        env: { ...env, FAKE_STDIN: seen },
      });
      expect(piped.exitCode).toBe(0);
      expect(read(seen)).toBe("");
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});
