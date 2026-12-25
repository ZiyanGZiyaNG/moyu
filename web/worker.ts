import { MoyuError, formatError } from "../src/errors.ts";
import { show } from "../src/values.ts";
import { record, type TraceStep } from "../src/trace.ts";
import { VM } from "../src/vm.ts";

export interface Job { source: string; trace: boolean }

export type Message =
  | { type: "output"; text: string }
  | { type: "limit" }
  | { type: "error"; text: string; pos: number }
  | { type: "trace"; steps: TraceStep[]; output: string; error: string | null; truncated: boolean }
  | { type: "done"; value: string | null; ms: number };

const MAX_CHARS = 500_000;
const send = (m: Message) => postMessage(m);

function trace(source: string): void {
  try {
    const { steps, output, error, truncated } = record(source);
    send({ type: "trace", steps, output, error: error && formatError(source, error, false), truncated });
  } catch (err) {
    // 語法錯誤在 record 裡就會變成 error，走到這裡代表墨語本身有問題
    send({ type: "error", text: `墨語本身出了問題：${String(err)}`, pos: -1 });
  }
}

self.onmessage = (e: MessageEvent<Job>) => {
  const { source } = e.data;
  if (e.data.trace) return trace(source);
  let buffer = "";
  let total = 0;
  let last = performance.now();
  const flush = () => {
    if (buffer) send({ type: "output", text: buffer });
    buffer = "";
    last = performance.now();
  };
  const print = (text: string) => {
    if (total > MAX_CHARS) return; // 已通知主畫面，等著被停止
    total += text.length + 1;
    buffer += text + "\n";
    if (buffer.length > 20_000 || performance.now() - last > 50) flush();
    if (total > MAX_CHARS) { flush(); send({ type: "limit" }); }
  };
  const start = performance.now();
  try {
    const v = new VM({ print }).run(source);
    flush();
    send({ type: "done", value: v === null ? null : show(v, true), ms: performance.now() - start });
  } catch (err) {
    flush();
    if (err instanceof MoyuError) send({ type: "error", text: formatError(source, err, false), pos: err.pos });
    else send({ type: "error", text: `墨語本身出了問題：${String(err)}`, pos: -1 });
  }
};
