import { NativeError, chance } from "../src/builtins.ts";
import type { Shape } from "../src/turtle.ts";
import { MoyuError, formatError } from "../src/errors.ts";
import { show } from "../src/values.ts";
import { record, type TraceStep } from "../src/trace.ts";
import { VM } from "../src/vm.ts";

/**
 * 網頁裡的程式沒辦法停下來等輸入，所以缺輸入時先結束，等使用者填好再從頭重跑一次。
 * replay 是先前用過的亂數與時間，重跑時照順序給，結果才會一樣。
 */
export interface Job { source: string; trace: boolean; inputs: string[]; replay: number[] }

export type Message =
  | { type: "output"; text: string }
  | { type: "limit" }
  | { type: "shapes"; shapes: Shape[] }
  | { type: "input"; prompt: string; replay: number[] }
  | { type: "error"; text: string; pos: number }
  | { type: "trace"; steps: TraceStep[]; output: string; shapes: Shape[]; error: string | null; truncated: boolean }
  | { type: "done"; value: string | null; ms: number };

const MAX_CHARS = 500_000;
const send = (m: Message) => postMessage(m);

function trace(source: string, inputs: string[]): void {
  let used = 0;
  try {
    const { steps, output, shapes, error, truncated } = record(source, undefined, (): string => {
      if (used >= inputs.length) throw new NativeError("這裡需要輸入。請先在「輸出」分頁執行一次並填好，再回來逐步執行");
      return inputs[used++]!;
    });
    send({ type: "trace", steps, output, shapes, error: error && formatError(source, error, false), truncated });
  } catch (err) {
    // 語法錯誤在 record 裡就會變成 error，走到這裡代表墨語本身有問題
    send({ type: "error", text: `墨語本身出了問題：${String(err)}`, pos: -1 });
  }
}

self.onmessage = (e: MessageEvent<Job>) => {
  const { source, inputs, replay } = e.data;
  let used = 0;
  const repeat = (fresh: () => number) => () => {
    if (used === replay.length) replay.push(fresh());
    return replay[used++]!;
  };
  chance.random = repeat(chance.random);
  chance.now = repeat(chance.now);
  if (e.data.trace) return trace(source, inputs);
  let buffer = "";
  let total = 0;
  let last = performance.now();
  let shapes: Shape[] = [];
  const flush = () => {
    if (buffer) send({ type: "output", text: buffer });
    if (shapes.length) send({ type: "shapes", shapes });
    buffer = "";
    shapes = [];
    last = performance.now();
  };
  const print = (text: string) => {
    if (total > MAX_CHARS) return; // 已通知主畫面，等著被停止
    total += text.length + 1;
    buffer += text + "\n";
    if (buffer.length > 20_000 || performance.now() - last > 50) flush();
    if (total > MAX_CHARS) { flush(); send({ type: "limit" }); }
  };
  const waiting = Symbol("等待輸入");
  let asked = 0;
  const input = (prompt: string): string => {
    const answer = inputs[asked++];
    if (answer === undefined) {
      flush();
      send({ type: "input", prompt, replay });
      throw waiting;
    }
    print(prompt + answer);
    return answer;
  };
  const draw = (s: Shape) => {
    shapes.push(s);
    if (performance.now() - last > 50) flush();
  };
  const start = performance.now();
  try {
    const vm = new VM({ print, input, draw });
    const v = vm.run(source);
    const ms = performance.now() - start;
    let tests = 0, failed = 0;
    vm.runTests(({ name, error }) => {
      tests++;
      if (error) failed++;
      print(`${error ? "✗" : "✓"} ${name}${error ? `\n${formatError(source, error, false)}` : ""}`);
    });
    if (tests) print(`${tests} 項測試，${failed ? `${failed} 項失敗` : "全部通過"}`);
    flush();
    send({ type: "done", value: v === null ? null : show(v, true), ms });
  } catch (err) {
    if (err === waiting) return;
    flush();
    if (err instanceof MoyuError) send({ type: "error", text: formatError(source, err, false), pos: err.pos });
    else send({ type: "error", text: `墨語本身出了問題：${String(err)}`, pos: -1 });
  }
};
