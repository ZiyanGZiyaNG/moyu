import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { Debugger, preview, snapLine, statementLines, variableGroups, type Step } from "../src/debugger.ts";
import { locate } from "../src/errors.ts";
import { record } from "../src/trace.ts";
import type { Value } from "../src/values.ts";
import { VM } from "../src/vm.ts";

const SRC = `函式 平方(數) {
    令 果 = 數 * 數
    回傳 果
}

# 註解
令 和 = 0
對於 甲 在 1 到 3 {
    和 += 平方(甲)
}
印出(和)`;

/** 依序給指令，回傳每次停下的「行:深度」 */
function drive(src: string, commands: Step[], setup?: (d: Debugger, vm: VM) => void, first: Step = "步入", look?: (vm: VM) => void): string[] {
  const stops: string[] = [];
  const vm = new VM({ print() {} }, { debug: true });
  const d = new Debugger(vm, () => {
    stops.push(`${locate(src, vm.current.pos).line}:${vm.depth}`);
    look?.(vm);
    return commands.shift() ?? "繼續";
  }, first);
  setup?.(d, vm);
  vm.run(src, "主");
  return stops;
}

test("步入、步過、步出", () => {
  assert.deepEqual(drive(SRC, Array(7).fill("步入")), ["1:1", "7:1", "8:1", "9:1", "2:2", "3:2", "9:1", "2:2"]);
  assert.deepEqual(drive(SRC, Array(9).fill("步過")), ["1:1", "7:1", "8:1", "9:1", "9:1", "9:1", "11:1"]);
  assert.deepEqual(drive(SRC, ["步入", "步入", "步入", "步入", "步出"]), ["1:1", "7:1", "8:1", "9:1", "2:2", "9:1"]);
});

test("中斷點：對齊到敘述、條件、每圈都停", () => {
  const lines = statementLines(SRC);
  assert.equal(snapLine(lines, 5), 7);
  assert.equal(snapLine(lines, 99), null);
  assert.deepEqual(drive(SRC, [], (d) => d.setBreakpoints("主", [{ line: 3 }]), "繼續"), ["3:2", "3:2", "3:2"]);
  assert.deepEqual(drive(SRC, [], (d) => d.setBreakpoints("主", [{ line: 3, condition: "果 > 3 且 和 < 4" }]), "繼續"), ["3:2"]);
  assert.deepEqual(drive("當 真 {\n  跳出\n}", [], (d) => d.setBreakpoints("主", [{ line: 1 }]), "繼續"), ["1:1"]);
  assert.equal(statementLines("令 = ").size, 0);
  assert.ok(statementLines("沒這個()\n印出(1)").size === 2);
});

test("查看變數與運算式，而且不影響執行結果", () => {
  const src = "類別 甲 { 做(乙) { 令 丙 = 乙 + 1\n 回傳 [1].轉換(丁 => {\n 回傳 丁 + 丙 }) } }\n定 物 = 甲()\n物.值 = 7\n令 結 = 物.做(2)\n印出(結)";
  let seen = 0;
  const stops = drive(src, [], (d) => d.setBreakpoints("主", [{ line: 3 }]), "繼續", (vm) => {
    seen++;
    assert.deepEqual(variableGroups(vm, 0, "主").map((g) => [g.title, [...g.variables.keys()]]), [["區域變數", ["丁"]], ["外層變數", ["丙"]], ["全域變數", ["甲", "物"]]]);
    assert.equal(vm.evaluate("丁 + 丙"), 4);
    assert.equal(vm.evaluate("[1, 2].轉換(戊 => 戊 + 丙).總和()"), 9);
    assert.equal(vm.evaluate("自己.值 + 乙", 1), 9);
    assert.throws(() => vm.evaluate("沒有"), /找不到/);
    assert.throws(() => vm.evaluate("1 / 0"), /除以零/);
    assert.throws(() => vm.evaluate("令 甲 = 1"), /只能輸入一個運算式/);
    assert.deepEqual(vm.inspect().map((f) => f.name), ["匿名函式", "做", "主程式"]);
  });
  assert.deepEqual([stops.length, seen], [1, 1]);
});

test("預覽有長度上限", () => {
  const big: Value = Array.from({ length: 1e6 }, (_, i) => i);
  assert.ok(preview(big).length < 500);
  const loop: Value[] = [];
  loop.push(loop);
  assert.ok(preview(loop).length < 100);
  assert.equal(preview(new Map<string, Value>([["甲", [1, "二", null]]])), "{甲: [1, 「二」, 空]}");
});

test("錄製：步數、輸出位置、錯誤與上限", () => {
  const t = record(SRC);
  assert.deepEqual(t.steps.map((s) => s.line), [1, 7, 8, 9, 2, 3, 9, 2, 3, 9, 2, 3, 11]);
  assert.deepEqual(t.steps[5]!.groups[0], { title: "區域變數", variables: [["數", "1"], ["果", "1"]] });
  assert.deepEqual([t.output, t.error, t.truncated], ["14\n", null, false]);
  assert.match(record("印出(1)\n1 / 0").error!.message, /除以零/);
  const endless = record("令 甲 = 0\n當 真 { 嘗試 { 甲 += 1 } 捕捉 { } }", 50);
  assert.deepEqual([endless.steps.length, endless.truncated], [50, true]);
});

test("除錯模式不改變範例的輸出", () => {
  for (const f of ["成績單", "質數", "計數器"]) {
    const run = (...flags: string[]) => spawnSync(process.execPath, ["src/cli.ts", ...flags, `examples/${f}.墨`], { encoding: "utf8", input: "續\n" });
    const debug = run("--debug").stdout;
    assert.ok(debug.endsWith(run().stdout), f);
  }
});

test("命令列除錯", () => {
  const r = spawnSync(process.execPath, ["src/cli.ts", "--debug", "examples/計數器.墨"], {
    encoding: "utf8", input: "點 6\n續\n看 名稱\n看 次數 + 1\n疊\n變\n點 6\n續\n",
  });
  assert.match(r.stdout, /中斷點在第 6 行[\s\S]*停在中斷點[\s\S]*「小計數器」[\s\S]*除錯> 2[\s\S]*主程式（第 \d+ 行）[\s\S]*取消第 6 行/);
  assert.equal(r.status, 0);
});
