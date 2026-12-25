import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { analyze, builtinDoc, complete, declarationAt, documentation, format, rename, unused, wordEnd } from "../src/analysis.ts";
import { globals } from "../src/builtins.ts";
import { tokenize } from "../src/lexer.ts";

const SRC = `# 把數字加倍
# 很簡單
函式 加倍(數, 倍 = 2) {
    令 沒用到 = 1
    回傳 [數].轉換(甲 => 甲 * 倍)
}
令 數 = 加倍(3)
印出(「結果 {數}」)
`;

test("宣告與使用位置：同名但不同範圍要分開", () => {
  const a = analyze(SRC);
  assert.deepEqual(a.errors, []);
  const at = (needle: string, from = 0) => SRC.indexOf(needle, from);
  const param = declarationAt(a, SRC, at("數].轉換"))!;
  assert.deepEqual([param.kind, param.pos], ["參數", at("數, 倍")]);
  const global = declarationAt(a, SRC, at("數}"))!;
  assert.deepEqual([global.kind, global.pos, global.refs], ["變數", at("數 = 加倍"), [at("數}")]]);
  const fn = declarationAt(a, SRC, at("加倍(3)"))!;
  assert.equal(fn.signature, "加倍(數, 倍 = …)");
  assert.equal(documentation(SRC, fn), "把數字加倍\n很簡單");
  assert.deepEqual(unused(a).map((d) => d.name), ["沒用到"]);
  for (const d of a.decls) for (const p of [d.pos, ...d.refs]) assert.equal(SRC.slice(p, wordEnd(SRC, p)), d.name);
});

test("一次回報多個名稱錯誤；語法錯誤只有一個", () => {
  assert.deepEqual(analyze("印處(1)\n令 甲 = 乙\n定 丙 = 1\n丙 = 2\n令 甲 = 3").errors.map((e) => e.message.slice(0, 6)), ["找不到「印處", "找不到「乙」", "「丙」是固定", "「甲」已經宣"]);
  assert.equal(analyze("令 = 1").errors.length, 1);
});

test("自動完成", () => {
  const names = (src: string) => complete(analyze(src), src, src.length).map((s) => s.name);
  assert.ok(["印出", "加倍", "令", "且"].every((n) => names(SRC).includes(n)));
  const member = names("定 物 = {身高: 3}\n類別 甲 { 跑() { } }\n物.");
  assert.ok(["身高", "轉換", "鍵"].every((n) => member.includes(n)), String(member));
  assert.ok(!member.includes("印出"));
  assert.ok(!names("物.身").includes("身"));
});

test("每個內建名稱都有說明", () => {
  for (const name of globals({ print() {} }).keys()) assert.match(builtinDoc(name)!, /[(　]/, name);
  for (const name of globals({ print() {} }).keys()) assert.notEqual(builtinDoc(name), `${name}(…)`);
});

test("排版：縮排正確、重複執行不變、不改變程式內容", () => {
  assert.equal(format("如果 真 {\n印出(\n1,\n  2\n)   \n  } 否則 {\n[1]\n.長度()\n}\n"), "如果 真 {\n    印出(\n        1,\n        2\n    )\n} 否則 {\n    [1]\n        .長度()\n}\n");
  assert.equal(format("印出(「一  \n  二」)  "), "印出(「一  \n  二」)");
  assert.equal(format("壞掉「"), "壞掉「");
  const shape = (s: string) => tokenize(s).map((t) => `${t.kind}:${t.text}:${JSON.stringify(t.parts?.filter((p) => typeof p === "string") ?? "")}`);
  for (const f of readdirSync("examples")) {
    const src = readFileSync(`examples/${f}`, "utf8");
    assert.equal(format(src), src, f);
    assert.deepEqual(shape(format(src.replace(/^ +/gm, ""))), shape(src));
    assert.equal(format(src.replace(/^ +/gm, "")), src, f);
  }
});

test("改名：只改同一個變數，並擋下衝突", () => {
  const apply = (src: string, needle: string, to: string) => {
    const edits = rename(analyze(src), src, src.indexOf(needle), to);
    return typeof edits === "string" ? edits : edits.reduceRight((t, e) => t.slice(0, e.start) + e.text + t.slice(e.end), src);
  };
  assert.match(apply(SRC, "數, 倍", "值"), /加倍\(值, 倍 = 2\)[\s\S]*\[值\]\.轉換[\s\S]*令 數 = 加倍\(3\)[\s\S]*\{數\}/);
  assert.equal(apply("令 {姓名} = {姓名: 1}\n印出(姓名)", "姓名", "名"), "令 {姓名: 名} = {姓名: 1}\n印出(名)");
  assert.match(apply(SRC, "數, 倍", "倍"), /衝突/);
  assert.match(apply("令 外 = 1\n函式 做(甲) { 回傳 外 + 甲 }", "甲", "外"), /衝突/);
  assert.match(apply(SRC, "數, 倍", "如果"), /不能當作名稱/);
  assert.match(apply(SRC, "數, 倍", "甲 乙"), /不能當作名稱/);
  assert.match(apply("匯入 {甲} 自 「乙」\n甲()", "甲", "丙"), /原本的檔案/);
});
