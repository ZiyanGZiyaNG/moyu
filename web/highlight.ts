import { Lexer, type Token } from "../src/lexer.ts";

export interface Segment { text: string; cls: string }

/** 把原始碼切成上色片段；所有片段接起來一定等於原文 */
export function highlight(src: string): Segment[] {
  const tokens: Token[] = [];
  try {
    new Lexer(src).run(false, tokens);
  } catch {
    // 還沒打完的程式也要能上色：保留出錯前已經切好的部分
  }
  const out: Segment[] = [];
  let at = 0;
  const push = (end: number, cls: string) => {
    if (end > at) out.push({ text: src.slice(at, end), cls });
    at = Math.max(at, end);
  };
  const gap = (end: number) => {
    // token 之間只會有空白和註解
    while (at < end) {
      const rest = src.slice(at, end);
      const blank = /^[\s\ufeff]+/.exec(rest);
      if (blank) { push(at + blank[0].length, ""); continue; }
      const eol = rest.indexOf("\n");
      const comment = /^(?:[#＃]|[/／]{2})/.test(rest);
      push(eol < 0 ? end : at + eol, comment ? "comment" : "");
    }
  };
  const walk = (list: Token[], between: (end: number) => void) => {
    list.forEach((t, i) => {
      if (t.kind === "eof") return;
      between(t.start);
      if (t.kind === "string") {
        for (const p of t.parts!) {
          if (typeof p === "string" || !p.length) continue;
          push(p[0]!.start, "string");
          walk(p, gap);
          gap(p.at(-1)!.start);
        }
        push(t.end, "string");
      } else {
        const after = list[i + 1];
        const call = t.kind === "ident" && after?.kind === "op" && after.text === "(";
        push(t.end, t.kind === "number" ? "number" : t.kind === "keyword" || t.word ? "keyword" : call ? "call" : "");
      }
    });
  };
  walk(tokens, gap);
  gap(src.length);
  return out;
}
