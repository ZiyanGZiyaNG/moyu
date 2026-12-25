import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { DebugSession, type Message } from "../editors/vscode/src/debug-session.ts";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "moyu-dap-")));
after(() => rmSync(dir, { recursive: true }));

/** 假裝是編輯器：送要求、等回應、等事件 */
function client(files: Record<string, string>, input: (p: string) => Promise<string | null> = async () => null) {
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  const seen: Message[] = [];
  let wake = () => {};
  const session = new DebugSession((m) => { seen.push(m); wake(); }, input);
  let seq = 0;
  let cursor = 0;
  const until = async (match: (m: Message) => boolean, from: number): Promise<Message> => {
    for (let i = from; ; i++) {
      while (i >= seen.length) await new Promise<void>((r) => { wake = r; });
      if (match(seen[i]!)) return seen[i]!;
    }
  };
  const request = async (command: string, args: object = {}): Promise<any> => {
    const id = ++seq;
    void session.handle({ type: "request", seq: id, command, arguments: args });
    const r = await until((m) => m.type === "response" && m["request_seq"] === id, 0);
    if (!r["success"]) throw new Error(String(r["message"]));
    return r["body"];
  };
  const event = async (name: string) => {
    const m = await until((x) => x.type === "event" && x["event"] === name, cursor);
    cursor = seen.indexOf(m) + 1;
    return m["body"] as any;
  };
  return {
    session, request, event,
    output: (category = "stdout") => seen.filter((m) => m["event"] === "output" && (m["body"] as any).category === category).map((m) => (m["body"] as any).output).join(""),
    async launch(points: Record<string, object[]> = {}, extra: object = {}) {
      await request("initialize");
      await request("launch", { program: join(dir, "主.墨"), ...extra });
      const verified = [];
      for (const [f, breakpoints] of Object.entries(points)) verified.push((await request("setBreakpoints", { source: { path: join(dir, f) }, breakpoints })).breakpoints);
      await request("configurationDone");
      return verified;
    },
    async line() {
      const { stackFrames } = await request("stackTrace", { threadId: 1 });
      return stackFrames.map((f: any) => `${f.source.name}:${f.line}`);
    },
  };
}

const MAIN = `匯入 「工具」 為 工具

函式 算(甲) {
    定 乙 = 工具.加一(甲)
    回傳 {結果: [乙, 甲]}
}
對於 數 在 1 到 3 {
    印出(算(數))
}`;
const TOOL = "函式 加一(值) {\n    回傳 值 + 1\n}";

test("中斷點、跨檔案步入、變數展開、運算式", { timeout: 10_000 }, async () => {
  const c = client({ "主.墨": MAIN, "工具.墨": TOOL });
  const [points] = await c.launch({ "主.墨": [{ line: 2 }, { line: 4, condition: "甲 == 2" }, { line: 99 }] });
  assert.deepEqual(points.map((b: any) => [b.verified, b.line]), [[true, 3], [true, 4], [false, 99]]);
  assert.equal((await c.event("stopped")).reason, "breakpoint");
  assert.deepEqual(await c.line(), ["主.墨:3"]);
  await c.request("continue");
  await c.event("stopped");
  assert.deepEqual(await c.line(), ["主.墨:4", "主.墨:8"]);
  assert.equal(c.output(), "{結果: [2, 1]}\n");
  await c.request("stepIn");
  await c.event("stopped");
  assert.deepEqual(await c.line(), ["工具.墨:2", "主.墨:4", "主.墨:8"]);
  await c.request("stepOut");
  await c.event("stopped");
  assert.deepEqual(await c.line(), ["主.墨:5", "主.墨:8"]);
  const { scopes } = await c.request("scopes", { frameId: 1 });
  assert.deepEqual(scopes.map((s: any) => s.name), ["區域變數", "全域變數"]);
  const { variables } = await c.request("variables", { variablesReference: scopes[0].variablesReference });
  assert.deepEqual(variables.map((v: any) => [v.name, v.value]), [["甲", "2"], ["乙", "3"]]);
  const r = await c.request("evaluate", { expression: "[{深: 甲}, 乙]", frameId: 1 });
  assert.equal(r.result, "[{深: 2}, 3]");
  const inner = (await c.request("variables", { variablesReference: r.variablesReference })).variables;
  assert.deepEqual(inner.map((v: any) => [v.name, v.value, v.variablesReference > 0]), [["0", "{深: 2}", true], ["1", "3", false]]);
  assert.equal((await c.request("evaluate", { expression: "數 * 10", frameId: 2 })).result, "20");
  await assert.rejects(c.request("evaluate", { expression: "沒有", frameId: 1 }), /找不到/);
  await c.request("continue");
  assert.equal((await c.event("exited")).exitCode, 0);
  assert.equal(c.output().split("\n").length, 4);
});

test("執行中暫停、改中斷點、強制結束", { timeout: 10_000 }, async () => {
  const c = client({ "主.墨": "令 甲 = 0\n當 真 {\n    甲 += 1\n    甲 = 甲 % 1000\n}" });
  await c.launch();
  await c.request("pause");
  assert.equal((await c.event("stopped")).reason, "pause");
  await c.request("continue");
  await c.request("setBreakpoints", { source: { path: join(dir, "主.墨") }, breakpoints: [{ line: 4 }] });
  assert.equal((await c.event("stopped")).reason, "breakpoint");
  assert.deepEqual(await c.line(), ["主.墨:4"]);
  await c.request("continue");
  await c.request("disconnect");
  await c.event("terminated");
});

test("輸入、執行錯誤、語法錯誤、開頭就停", { timeout: 10_000 }, async () => {
  const a = client({ "主.墨": "定 名 = 輸入(「名字？」)\n印出(「嗨{名}」)\n1 / 0" }, async (p) => (p === "名字？" ? "小美" : null));
  await a.launch({}, { stopOnEntry: true });
  assert.equal((await a.event("stopped")).reason, "entry");
  await a.request("next");
  await a.event("stopped");
  await a.request("continue");
  assert.equal((await a.event("exited")).exitCode, 1);
  assert.equal(a.output(), "名字？小美\n嗨小美\n");
  assert.match(a.output("stderr"), /第 3 行.*除以零/);

  const b = client({ "主.墨": "令 = 1" });
  await b.launch({ "主.墨": [{ line: 1 }] });
  assert.equal((await b.event("exited")).exitCode, 1);
  await assert.rejects(client({}).request("launch", { program: join(dir, "沒有.墨") }), /讀不到檔案/);
});

test("不除錯直接執行時忽略中斷點", { timeout: 10_000 }, async () => {
  const c = client({ "主.墨": MAIN, "工具.墨": TOOL });
  await c.launch({ "主.墨": [{ line: 4 }] }, { noDebug: true });
  assert.equal((await c.event("exited")).exitCode, 0);
});
