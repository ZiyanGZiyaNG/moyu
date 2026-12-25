import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { analyze } from "../src/analysis.ts";
import { MoyuError } from "../src/errors.ts";
import { bounds, toSvg, type Shape } from "../src/turtle.ts";
import { VM } from "../src/vm.ts";
import { GUIDE } from "../web/guide.ts";

/** 型別檢查要抓到，而且真的執行也要出錯，證明不是誤報 */
function bad(src: string, pattern: RegExp): void {
  const { errors, problems } = analyze(src);
  assert.deepEqual(errors.map((e) => e.message), [], src);
  assert.equal(problems.length, 1, `${src} → ${JSON.stringify(problems)}`);
  assert.match(problems[0]!.message, pattern);
  assert.throws(() => new VM({ print() {} }).run(src), MoyuError, src);
}
const good = (src: string) => assert.deepEqual(analyze(src).problems, [], src);

test("抓得到的型別錯誤", () => {
  bad("1 + [1]", /數字和清單不能用「\+」/);
  bad("令 甲 = 「3」\n甲 * 2", /字串和數字不能用「\*」/);
  bad("函式 做() { 印出(1) }\n做() + 1", /空和數字/);
  bad("函式 倍(數) { 回傳 數 * 2 }\n倍(1).長度()", /數字沒有「長度」/);
  bad("函式 甲(乙) { }\n甲(1, 2)", /需要 1 個參數，但給了 2 個/);
  bad("[1].長渡()", /想寫「長度」/);
  bad("「甲」.重複()", /「重複」需要 1 個/);
  bad("5()", /不是函式/);
  bad("對於 甲 在 5 { }", /只能走訪/);
  bad("1 < 「2」", /比較大小/);
  bad("-「甲」", /負號/);
  bad("平方根(「4」)", /需要數字/);
  bad("[1][「甲」]", /索引必須是整數/);
  bad("令 [甲] = {甲: 1}", /只有清單/);
  bad("類別 貓 { 建立(名) { 自己.名 = 名 } 叫() { } }\n貓()", /「貓」需要 1 個/);
  bad("類別 貓 { 叫() { } }\n定 咪 = 貓()\n咪.教()", /貓沒有「教」/);
  bad("定 甲 = 3\n甲 / 0", /除以零/);
  bad("令 和 = 0\n對於 甲 在 1 到 3 { 和 += 甲 }\n和.加入(1)", /數字沒有「加入」/);
  bad("函式 遞(數) { 如果 數 < 1 { 回傳 0 }\n 回傳 遞(數 - 1) }\n遞(2) + 真", /數字和布林/);
});

test("不確定時不抱怨", () => {
  good("令 甲 = 1\n甲 = 「二」\n甲.長度()");
  good("令 甲 = 空\n如果 甲 == 空 { 甲 = [1] }\n甲.加入(2)");
  good("函式 看(甲) { 回傳 甲.長度() + 甲 * 2 }");
  good("函式 選(甲) { 如果 甲 { 回傳 1 }\n 回傳 「一」 }\n選(真) + [1]");
  good("嘗試 { 1 + [] } 捕捉 { }");
  good("類別 甲 { 做() { 自己.子類別的方法() } }\n類別 乙 繼承 甲 { 子類別的方法() { } }\n乙().做()");
  good("類別 甲 { }\n定 物 = 甲()\n物.新 = 1\n印出(物.新)");
  good("匯入 {甲} 自 「乙」\n類別 丙 繼承 甲 { }\n丙(1, 2).什麼()");
  good("定 物 = {長度: 5}\n物.長度 + 1");
  for (const g of GUIDE) good(g.code);
  for (const f of readdirSync("examples")) good(readFileSync(`examples/${f}`, "utf8"));
});

function run(src: string): string {
  const out: string[] = [];
  new VM({ print: (t) => out.push(t) }).run(src);
  assert.deepEqual(analyze(src).problems, [], src);
  return out.join("\n");
}

test("清單產生式", () => {
  assert.equal(run("印出([甲 * 2 對於 甲 在 1 到 5 如果 甲 % 2 == 1], [「{位}{字}」 對於 位、字 在 「好的」])"), "[2, 6, 10] [「0好」, 「1的」]");
  assert.equal(run("印出([[甲 * 乙 對於 乙 在 1 到 2] 對於 甲 在 1 到 2])"), "[[1, 2], [2, 4]]");
  assert.equal(run("類別 盒 { 建立(倍) { 自己.倍 = 倍 } 做(列) { 回傳 [項 * 自己.倍 對於 項 在 列] } }\n印出(盒(3).做([1, 2]))"), "[3, 6]");
  assert.equal(run("定 群 = [() => 甲 對於 甲 在 1 到 3]\n印出(群.轉換(函 => 函()))"), "[1, 2, 3]");
  assert.ok(analyze("印出([甲 對於 甲 在 [1]])").decls.every((d) => !d.name.includes("結果")));
});

test("用範圍取一段", () => {
  assert.equal(run("印出([5, 6, 7, 8][1 到 2], 「你好世界」[2 到 3], [1, 2][[-1, 0]])"), "[6, 7] 世界 [2, 1]");
  assert.throws(() => run("[1][0 到 1]"), /超出範圍/);
});

test("轉字串", () => {
  const cls = "類別 點 { 建立(橫) { 自己.橫 = 橫 } 轉字串() { 回傳 「點{自己.橫}」 } }\n";
  assert.equal(run(cls + "定 甲 = 點(1)\n印出(甲, 「在{甲}」, 甲 + 「！」, 「看」 + 甲, 字串(甲))"), "點1 在點1 點1！ 看點1 點1");
  assert.throws(() => run("類別 壞 { 轉字串() { 回傳 1 / 0 } }\n嘗試 { 印出(壞()) } 捕捉 { }\n「{壞()}」"), /除以零/);
});

test("測試區塊與命令列檢查", () => {
  const dir = mkdtempSync(join(tmpdir(), "moyu-"));
  try {
    const file = join(dir, "甲.墨");
    const cli = (...a: string[]) => spawnSync(process.execPath, ["src/cli.ts", ...a, file], { encoding: "utf8" });
    writeFileSync(file, "函式 加(甲, 乙) { 回傳 甲 + 乙 }\n測試 「會過」 { 斷言相等(加(1, 2), 3)\n 斷言(真) }\n測試 「不會過」 { 令 值 = 加(1, 1)\n 斷言相等(值, 3) }\n測試 「還是會跑」 { 如果 真 { 回傳 } }\n令 測試 = 5\n印出(測試)");
    assert.equal(cli().stdout, "5\n");
    const t = cli("--test");
    assert.match(t.stdout, /✓ 會過\n✗ 不會過\n[\s\S]*應該是 3，但得到 2[\s\S]*✓ 還是會跑\n2 項通過，1 項失敗/);
    assert.equal(t.status, 1);
    assert.match(cli("--check").stdout, /沒有發現問題/);
    writeFileSync(file, "印出(1 - 「一」)");
    const c = cli("--check");
    assert.match(c.stdout, /型別問題（第 1 行[\s\S]*找到 1 個問題/);
    assert.equal(c.status, 1);
  } finally { rmSync(dir, { recursive: true }); }
});

test("畫筆", () => {
  const shapes: Shape[] = [];
  let saved = "";
  const vm = new VM({ print() {}, draw: (s) => shapes.push(s), files: { read: () => "", exists: () => false, write: (_, t) => { saved = t; } } });
  vm.run("畫筆.顏色(「紅色」)\n畫筆.開始填色()\n重複 4 次 { 畫筆.前進(100)\n 畫筆.右轉(90) }\n畫筆.結束填色()\n畫筆.抬筆()\n畫筆.移到(300, 0)\n畫筆.寫字(「<好>」)\n畫筆.存檔(「圖.svg」)");
  assert.deepEqual(shapes.map((s) => s.type), ["line", "line", "line", "line", "fill", "text"]);
  assert.deepEqual((shapes[0] as any).points[1].map(Math.round), [0, 100]);
  assert.deepEqual((shapes[1] as any).points[1].map(Math.round), [100, 100]);
  assert.match(saved, /^<svg[\s\S]*#c8322b[\s\S]*&#60;好&#62;/);
  assert.ok(bounds([]).right > 0 && toSvg([]).includes("viewBox"));
  const fails = (src: string, p: RegExp) => assert.throws(() => new VM({ print() {} }).run(src), p);
  fails("畫筆.顏色(「\\\"/><script>」)", /不認識的顏色/);
  fails("畫筆.前進(「遠」)", /必須是數字/);
  fails("當 真 { 畫筆.前進(1) }", /畫太多/);
  fails("畫筆.存檔(「甲」)", /不能讀寫檔案/);
});
