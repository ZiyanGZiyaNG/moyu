import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { disassemble } from "../src/disasm.ts";
import { MoyuError, formatError } from "../src/errors.ts";
import { OPS } from "../src/opcodes.ts";
import { VM } from "../src/vm.ts";
import { analyze } from "../src/analysis.ts";

function run(src: string): string {
  const out: string[] = [];
  new VM({ print: (t) => out.push(t) }).run(src);
  return out.join("\n");
}
const is = (src: string, expected: string) => {
  assert.equal(run(src), expected, src);
  // 能順利執行的程式，型別檢查就不該抱怨
  const { errors, problems } = analyze(src);
  assert.deepEqual([errors.map((e) => e.message), problems], [[], []], src);
};
const fails = (src: string, pattern: RegExp) => {
  try { run(src); } catch (e) {
    assert.ok(e instanceof MoyuError, String(e));
    assert.match(e.message, pattern);
    return e;
  }
  return assert.fail(`應該要失敗：${src}`);
};

test("vm.ts 的指令編號與指令表一致", () => {
  const src = readFileSync("src/vm.ts", "utf8");
  const cases = [...src.matchAll(/case (\d+): \/\* (\S+) \*\//g)].map((m) => [Number(m[1]), m[2]] as const);
  assert.equal(cases.length, OPS.length);
  for (const [i, name] of cases) assert.equal(OPS[i]?.[0], name);
});

test("捕獲變數：共用、逐圈獨立、離開區塊後仍有效", () => {
  is("函式 做() { 令 甲 = 0\n 回傳 [() => { 甲 += 1 }, () => 甲] }\n定 對 = 做()\n對[0]()\n對[0]()\n印出(對[1]())", "2");
  is("定 群 = []\n令 數 = 0\n當 數 < 3 { 令 己 = 數\n 群.加入(() => { 己 += 10\n 回傳 己 })\n 數 += 1 }\n印出(群[0](), 群[0](), 群[2]())", "10 20 12");
  is("定 群 = []\n對於 甲 在 1 到 5 { 令 乙 = 甲 * 2\n 群.加入(() => 乙)\n 如果 甲 == 2 { 繼續 }\n 如果 甲 == 3 { 跳出 } }\n印出(群.轉換(函 => 函()))", "[2, 4, 6]");
  is("函式 外() { 令 甲 = 1\n 函式 中() { 回傳 () => { 甲 += 1\n 回傳 甲 } }\n 回傳 中() }\n定 函 = 外()\n函()\n印出(函())", "3");
});

test("互相遞迴與提前使用", () => {
  is("函式 偶(數) { 如果 數 == 0 { 回傳 真 }\n 回傳 奇(數 - 1) }\n函式 奇(數) { 如果 數 == 0 { 回傳 假 }\n 回傳 偶(數 - 1) }\n印出(偶(7))", "假");
  is("函式 外() { 函式 甲() { 回傳 乙() }\n 函式 乙() { 回傳 5 }\n 回傳 甲() }\n印出(外())", "5");
  fails("印出(甲)\n令 甲 = 1", /要先宣告/);
  fails("函式 看() { 回傳 甲 }\n看()\n令 甲 = 1", /還沒有值/);
  fails("函式 外() { 函式 看() { 回傳 甲 }\n 看()\n 令 甲 = 1 }\n外()", /還沒有值/);
  fails("函式 外() { 函式 改() { 甲 = 3 }\n 改()\n 令 甲 = 1 }\n外()", /還沒宣告完成/);
  fails("函式 改() { 甲 = 3 }\n改()\n令 甲 = 1", /還沒宣告完成/);
  is("令 甲 = 1\n{ 令 甲 = 甲 + 1\n 印出(甲) }", "2");
  fails("函式 甲(乙) { 令 乙 = 1 }", /已經宣告/);
});

test("名稱與常數錯誤在執行前就會發現", () => {
  const out: string[] = [];
  assert.throws(() => new VM({ print: (t) => out.push(t) }).run("印出(1)\n函式 沒呼叫() { 印處(2) }"), /找不到「印處」/);
  assert.deepEqual(out, []);
  fails("定 甲 = 1\n函式 改() { 甲 += 1 }", /固定/);
  fails("印出 = 1", /固定/);
});

test("嘗試與迴圈、回傳、回呼交錯", () => {
  is("對於 甲 在 1 到 3 { 嘗試 { 如果 甲 == 2 { 繼續 }\n 印出(甲) } 捕捉 { } }\n嘗試 { 拋出 「外」 } 捕捉 誤 { 印出(誤) }", "1\n3\n外");
  is("函式 甲() { 嘗試 { 回傳 1 } 捕捉 { 回傳 2 } }\n甲()\n嘗試 { 拋出 「乙」 } 捕捉 誤 { 印出(誤) }", "乙");
  is("嘗試 { [1, 2].轉換(甲 => 甲 / 0) } 捕捉 誤 { 印出(誤) }", "不能除以零");
  is("印出([1, 0].轉換(甲 => { 嘗試 { 回傳 6 / 甲 } 捕捉 { 回傳 「無」 } }))", "[6, 「無」]");
  is("嘗試 { 嘗試 { 拋出 1 } 捕捉 誤 { 拋出 誤 + 1 } } 捕捉 誤 { 印出(誤) }", "2");
  is("定 群 = []\n嘗試 { 令 甲 = 7\n 群.加入(() => 甲)\n 拋出 0 } 捕捉 { 令 乙 = 8\n 令 丙 = 9 }\n印出(群[0]())", "7");
  is("函式 深() { [1].轉換(甲 => 深()) }\n嘗試 { 深() } 捕捉 誤 { 印出(誤.開頭是(「函式互相呼叫」)) }\n嘗試 { 深() } 捕捉 誤 { 印出(1) }", "真\n1");
});

test("匹配：多個條件與巢狀", () => {
  is("函式 判(甲) { 回傳 匹配 甲 { 1、2、3 => 匹配 甲 { 2 => 「二」, 其他 => 「一三」 }, 其他 => 「外」 } }\n印出(判(1), 判(2), 判(3), 判(4))", "一三 二 一三 外");
  is("印出([匹配 1 { 1 => 甲 => 甲 + 1 }(4)])", "[5]");
});

test("走訪", () => {
  is("對於 位、數 在 5 到 6 { 印出(位, 數) }", "0 5\n1 6");
  is("定 列 = [1, 2]\n對於 甲 在 列 { 列.加入(甲) }\n印出(列)", "[1, 2, 1, 2]");
  is("定 列 = [1, 2, 3]\n對於 甲 在 列 { 列.取出()\n 印出(甲) }", "1\n2");
  fails("對於 甲 在 1 到 「三」 { }", /必須是數字/);
  fails("對於 甲 在 5 { }", /只能走訪/);
});

test("字典裡的函式與方法", () => {
  is("定 物 = {加: (甲, 乙) => 甲 + 乙, 長度: 3}\n印出(物.加(1, 2), 物.長度)", "3 3");
  fails("{ }\n印出({長度: 3}.長度())", /不是函式/);
  is("定 取 = [1, 2].長度\n印出(取())", "2");
});

test("數值邊界", () => {
  is("印出(-1 % 5, 1 % -5, -5 % 5 == 0, 5.5 % 2)", "4 -4 真 1.5");
  is("印出(0.1 + 0.2 == 0.3, 1e, 2)".replace(", 1e", ""), "假 2");
  fails("10 ** 400", /超出數字範圍/);
  fails("(-8) ** 0.5", /沒有實數結果/);
  fails("令 甲 = 「好」\n當 真 { 甲 += 甲 }", /資料太大/);
});

test("錯誤會附上呼叫過程", () => {
  const src = "函式 內() { 回傳 1 / 0 }\n函式 外() { 回傳 內() }\n\n外()";
  const text = formatError(src, fails(src, /除以零/));
  assert.match(text, /第 1 行[\s\S]*在「內」裡，由第 2 行呼叫\n  在「外」裡，由第 4 行呼叫$/);
});

test("互動模式：跨行保留變數，失敗的宣告可以重來", () => {
  const vm = new VM({ print() {} });
  vm.run("令 甲 = 1");
  assert.throws(() => vm.run("令 乙 = 1 / 0"));
  vm.run("令 乙 = 甲 + 1");
  assert.equal(vm.run("甲 + 乙"), 3);
  assert.throws(() => vm.run("令 甲 = 2"), /已經宣告/);
  vm.run("定 函 = () => { 甲 += 5\n 回傳 甲 }");
  assert.equal(vm.run("函()"), 6);
});

test("反組譯涵蓋內層函式", () => {
  const src = "定 加 = 甲 => 甲 + 1\n加(2)";
  const text = disassemble(new VM({ print() {} }).compile(src), src);
  assert.match(text, /── 主程式/);
  assert.match(text, /── 加（1 個參數）/);
});
