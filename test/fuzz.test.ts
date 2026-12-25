import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { MoyuError, formatError } from "../src/errors.ts";
import { VM } from "../src/vm.ts";

/** 固定種子的亂數（mulberry32），失敗時才能重現 */
function random(seed: number) {
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { int: (n: number) => Math.floor(next() * n), pick: <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)]! };
}

test("弄壞的程式只會得到墨語的錯誤，不會讓編譯器當掉", () => {
  const r = random(1);
  const sources = readdirSync("examples").map((f) => readFileSync(`examples/${f}`, "utf8"));
  const bits = ["{", "}", "(", ")", "【", "】", "「", "」", "=>", "=", "。", "、", "否則", "回傳", "匹配", "到", "次", "非", "\n", "\\", "😀", "0", "."];
  let broken = 0;
  for (let i = 0; i < 6000; i++) {
    let src = r.pick(sources);
    for (let n = 1 + r.int(3); n > 0; n--) {
      const at = r.int(src.length);
      src = src.slice(0, at) + (r.int(2) ? r.pick(bits) : "") + src.slice(at + r.int(4));
    }
    try {
      new VM({ print() {} }).compile(src);
    } catch (e) {
      assert.ok(e instanceof MoyuError, `種子 1，第 ${i} 次：${e}\n${src}`);
      assert.ok(e.pos >= 0 && e.pos <= src.length);
      formatError(src, e);
      broken++;
    }
  }
  assert.ok(broken > 1000);
});

test("隨機算式的結果與 JavaScript 相同", () => {
  const r = random(2);
  // 墨語允許混用比較與布林，所以分開產生數字式與布林式
  const num = (d: number): [string, string] => {
    if (!d) { const n = String(r.int(20)); return [n, n]; }
    const [a, b] = num(d - 1), [c, e] = num(d - 1);
    if (r.int(6) === 0) return [`-(${a})`, `-(${b})`];
    const op = r.pick(["+", "-", "*", "/"]);
    return r.int(2) ? [`(${a} ${op} ${c})`, `(${b} ${op} ${e})`] : [`${a} ${op} ${c}`, `${b} ${op} ${e}`];
  };
  const bool = (d: number): [string, string] => {
    if (!d) {
      const [a, b] = num(1), [c, e] = num(1);
      const [m, j] = r.pick([["小於", "<"], [">=", ">="], ["等於", "==="], ["≠", "!=="]] as const);
      return [`${a} ${m} ${c}`, `${b} ${j} ${e}`];
    }
    const [a, b] = bool(d - 1), [c, e] = bool(d - 1);
    if (r.int(4) === 0) return [`非 (${a})`, `!(${b})`];
    return r.int(2) ? [`${a} 且 ${c}`, `${b} && ${e}`] : [`(${a} 或 ${c})`, `(${b} || ${e})`];
  };
  let compared = 0;
  for (let i = 0; i < 3000; i++) {
    const [moyu, js] = i % 2 ? num(3) : bool(2);
    // 除以零在墨語是錯誤，這裡略過
    let actual;
    try { actual = new VM({ print() {} }).run(moyu); } catch (e) {
      assert.match((e as Error).message, /除以零/, moyu);
      continue;
    }
    assert.equal(actual, new Function(`return ${js}`)(), moyu);
    compared++;
  }
  assert.ok(compared > 1500);
});
