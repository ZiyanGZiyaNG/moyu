import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { test } from "node:test";
import { chineseNumber } from "../src/builtins.ts";
import { MoyuError, formatError } from "../src/errors.ts";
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
const value = (expr: string, expected: string) => is(`印出(${expr})`, expected);
const fails = (src: string, pattern: RegExp) =>
  assert.throws(() => run(src), (e) => e instanceof MoyuError && pattern.test(e.message) || assert.fail(`${src} → ${e}`));

test("運算優先順序", () => {
  value("1 + 2 * 3", "7");
  value("(1 + 2) × 3", "9");
  value("2 ** 3 ** 2", "512");
  value("-2 ** 2", "-4");
  value("10 - 3 - 2", "5");
  value("-1 % 5", "4");
  value("1 + 1 到 2 + 2", "[2, 3, 4]");
  value("非 1 等於 2", "真");
  value("非 真 或 真", "真");
  value("1 小於 2 且 2 小於 3", "真");
});

test("全形與半形寫法相同", () => {
  is("令　甲＝１２．５；印出（甲＋１）。印出(甲)", "13.5\n12.5");
  value("【1、2，3】", "[1, 2, 3]");
  value("3 ≥ 3 且 3 ≠ 4", "真");
});

test("字串：巢狀引號、插值、跳脫", () => {
  value("「他說「你好」」", "他說「你好」");
  is("令 名 = 「明」\n印出(「小{名}有{1 + 2}顆{「糖{名}」}」)", "小明有3顆糖明");
  value("「\\{甲\\}」", "{甲}");
  value("「{ {甲: 1}.甲 }」", "1");
  value("「𠮷野家」.長度()", "3");
  value("「𠮷野家」.反轉()", "家野𠮷");
  value('"半形" + 1', "半形1");
  value("「」", "");
});

test("變數、作用域與常數", () => {
  is("令 甲 = 1\n{ 令 甲 = 2\n 印出(甲) }\n印出(甲)", "2\n1");
  fails("定 甲 = 1\n甲 = 2", /固定/);
  fails("令 甲 = 1\n令 甲 = 2", /已經宣告/);
  fails("令 數量 = 1\n印出(數兩)", /是不是想寫「數量」/);
});

test("流程控制", () => {
  is("如果 假 { 印出(1) }\n否則 如果 真 { 印出(2) }\n否則 { 印出(3) }", "2");
  is("對於 甲 在 1到9 { 如果 甲 == 2 { 繼續 }\n 如果 甲 == 4 { 跳出 }\n 印出(甲) }", "1\n3");
  is("對於 鍵、值 在 {甲: 1, 乙: 2} { 印出(鍵, 值) }", "甲 1\n乙 2");
  is("對於 字 在 「你好」 { 印出(字) }", "你\n好");
  is("令 甲 = 0\n當 真 { 甲 += 1\n 如果 甲 > 4 { 跳出 } }\n印出(甲)", "5");
  is("令 甲 = 0\n重複 3次 { 甲 += 2 }\n印出(甲)", "6");
  fails("跳出", /迴圈/);
  fails("當 真 { 令 甲 = () => { 跳出 } }", /迴圈/);
  fails("回傳 1", /函式/);
});

test("函式、遞迴與閉包", () => {
  is("函式 階乘(數) { 如果 數 <= 1 { 回傳 1 }\n 回傳 數 * 階乘(數 - 1) }\n印出(階乘(10))", "3628800");
  is("定 加 = 甲 => 乙 => 甲 + 乙\n印出(加(1)(2))", "3");
  is("定 群 = []\n對於 甲 在 1 到 3 { 群.加入(() => 甲) }\n印出(群.轉換(函 => 函()))", "[1, 2, 3]");
  is("函式 沒事() { }\n印出(沒事())", "空");
  is("函式 找() { 對於 甲 在 1 到 9 { 當 真 { 回傳 甲 } } }\n印出(找())", "1");
  fails("函式 甲(乙) { }\n甲()", /需要 1 個參數，但給了 0 個/);
  fails("函式 無限() { 回傳 1 + 無限() }\n無限()", /遞迴太深/);
  is("函式 深(數) { 如果 數 == 0 { 回傳 0 }\n 否則 { 回傳 1 + 深(數 - 1) } }\n印出(深(9000))", "9000");
});

test("清單與字典", () => {
  is("令 甲 = [1, [2]]\n甲[1][0] += 5\n甲[-2] = 9\n印出(甲)", "[9, [7]]");
  is("令 人 = {名: 「明」}\n人.歲 = 3\n人[「歲」] += 1\n印出(人)", "{名: 「明」, 歲: 4}");
  value("[1, {甲: [2]}] == [1, {甲: [2]}]", "真");
  value("[3, 1, 2].排序().反轉()", "[3, 2, 1]");
  value("[1, 2, 3].累積(0, (甲, 乙) => 甲 + 乙)", "6");
  value("{甲: 1}.取得(「乙」, 0)", "0");
  is("令 甲 = [1]\n甲.加入(甲)\n印出(甲)", "[1, ……]");
  fails("[1][1]", /超出範圍/);
  fails("印出({姓名: 1}.姓明)", /是不是想寫「姓名」/);
  fails("[1, 「甲」].排序()", /無法比較/);
});

test("匹配", () => {
  value("匹配 3 { 1、2 => 「小」\n 其他 => 「大」 }", "大");
  value("匹配 [1, 2] { [1, 2] => 「中」, 其他 => 「否」 }", "中");
  fails("匹配 3 { 1 => 2 }", /沒有任何分支/);
});

test("錯誤處理", () => {
  is("嘗試 { 拋出 {碼: 7} } 捕捉 誤 { 印出(誤.碼) }", "7");
  is("嘗試 { 1 / 0 } 捕捉 誤 { 印出(誤) }", "不能除以零");
  is("嘗試 { 拋出 空 } 捕捉 誤 { 印出(誤) }", "空");
  is("函式 無限() { 無限() }\n嘗試 { 無限() } 捕捉 { 印出(「救回」) }\n嘗試 { 無限() } 捕捉 { 印出(「再救」) }", "救回\n再救");
});

test("語法：換行、結尾與錯誤訊息", () => {
  is("印出(\n1,\n2\n)", "1 2");
  is("令 甲 = [1, 2]\n  .轉換(乙 => 乙 * 2)\n印出(甲)", "[2, 4]");
  is("令 甲 = 1\n[2].轉換(印出)", "2");
  is("# 註解\n// 註解\n印出(1) # 尾巴", "1");
  is("", "");
  fails("印出(1", /應該要有「\)」/);
  fails("「沒關", /少了結尾/);
  fails("令 如果 = 1", /保留字/);
  fails("1 2", /換行/);
  fails("如果 真 { 印出(1)", /少了結尾/);
  fails("如果 甲 = 1 { }", /應該要有「\{」/);
});

test("錯誤位置：全形字對齊", () => {
  const src = "令 甲 = 1\n印出(乙)";
  try { run(src); assert.fail(); } catch (e) {
    assert.equal(formatError(src, e as MoyuError).split("\n").slice(1).join("\n"), "2 | 印出(乙)\n         ^");
  }
});

test("JavaScript 內建名稱不會外洩", () => {
  fails("constructor", /找不到/);
  fails("印出({甲: 1}.constructor)", /沒有/);
  fails("「」.toString", /沒有/);
  value("{constructor: 1}.constructor", "1");
});

test("中文數字", () => {
  const cases: [number, string][] = [
    [0, "零"], [10, "十"], [15, "十五"], [20, "二十"], [101, "一百零一"], [110, "一百一十"], [1001, "一千零一"],
    [10203, "一萬零二百零三"], [100000, "十萬"], [100010, "十萬零一十"], [100000001, "一億零一"], [-5, "負五"], [1.2e15, "一千二百兆"],
  ];
  for (const [n, s] of cases) assert.equal(chineseNumber(n), s);
});

test("命令列：範例、輸入與結束代碼", () => {
  const cli = (args: string[], input = "") => spawnSync(process.execPath, ["src/cli.ts", ...args], { input, encoding: "utf8" });
  for (const f of readdirSync("examples")) {
    assert.ok(execFileSync(process.execPath, ["src/cli.ts", `examples/${f}`], { encoding: "utf8", input: "", timeout: 10_000 }).length > 0, f);
  }
  const repl = cli([], "令 甲 = 2\n函式 倍(數) {\n回傳 數 * 甲\n}\n倍(21)\n乙\n");
  assert.match(repl.stdout, /42/);
  assert.match(repl.stdout, /找不到「乙」/);
  assert.equal(cli(["不存在.墨"]).status, 2);
});
