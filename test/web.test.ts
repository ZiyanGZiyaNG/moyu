import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { VM } from "../src/vm.ts";
import { GUIDE } from "../web/guide.ts";
import { highlight } from "../web/highlight.ts";

test("語法教學的每一段都能執行並有輸出", () => {
  for (const g of GUIDE) {
    const out: string[] = [];
    new VM({ print: (t) => out.push(t) }).run(g.code);
    assert.ok(out.length, g.title);
  }
});

test("上色不會改變原文，包括打到一半的程式", () => {
  for (const f of readdirSync("examples")) {
    const src = readFileSync(`examples/${f}`, "utf8");
    for (let i = 0; i <= src.length; i++) {
      const part = src.slice(0, i);
      assert.equal(highlight(part).map((s) => s.text).join(""), part);
    }
  }
});

test("插值裡的程式也會上色", () => {
  const cls = (t: string) => highlight("「共{長度(甲)}個」 # 註").find((s) => s.text === t)?.cls;
  assert.equal(cls("長度"), "call");
  assert.equal(cls("}個」"), "string");
  assert.equal(cls("# 註"), "comment");
});
