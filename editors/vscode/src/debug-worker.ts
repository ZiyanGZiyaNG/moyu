import { parentPort, receiveMessageOnPort, workerData } from "node:worker_threads";
import { Debugger, children, preview, variableGroups, type Breakpoint, type Reason, type Step } from "../../../src/debugger.ts";
import { MoyuError, formatError, locate } from "../../../src/errors.ts";
import { nodeHost } from "../../../src/host-node.ts";
import type { Value } from "../../../src/values.ts";
import { VM } from "../../../src/vm.ts";

/** 程式在這個執行緒裡跑。停下來時整個執行緒睡著，由主執行緒用 flag 叫醒 */
export interface Setup {
  flag: Int32Array;
  program: string;
  source: string;
  debug: boolean;
  stopOnEntry: boolean;
  breakpoints: [file: string, list: Breakpoint[]][];
}

export type Command =
  | { type: "step"; step: Step }
  | { type: "pause" }
  | { type: "breakpoints"; file: string; list: Breakpoint[] }
  | { type: "input"; text: string | null }
  | { type: "ask"; id: number; question: Question };

export type Question =
  | { type: "stack" }
  | { type: "scopes"; level: number }
  | { type: "variables"; ref: number }
  | { type: "evaluate"; level: number; text: string };

export interface Variable { name: string; value: string; ref: number }
export interface StackFrame { name: string; file: string; line: number; column: number }

export type Event =
  | { type: "output"; text: string }
  | { type: "stopped"; reason: Reason }
  | { type: "input"; prompt: string }
  | { type: "answer"; id: number; result?: unknown; error?: string }
  | { type: "end"; error: string | null };

const { flag, program, source, debug, stopOnEntry, breakpoints }: Setup = workerData;
const port = parentPort!;
const MAX_CHILDREN = 1000;

let buffer = "";
let flushed = Date.now();
const flush = () => {
  if (buffer) send({ type: "output", text: buffer });
  buffer = "";
  flushed = Date.now();
};
const send = (e: Event) => port.postMessage(e);

let step: Step | null = null;
let input: { text: string | null } | null = null;
/** 停下來時交給編輯器的可展開內容，繼續執行後就失效 */
let handles: Iterable<[string, Value]>[] = [];

const vm = new VM({
  ...nodeHost,
  print(text) {
    buffer += text + "\n";
    if (buffer.length > 8192 || Date.now() - flushed > 50) flush();
  },
  input(prompt) {
    flush();
    send({ type: "input", prompt });
    input = null;
    while (!input) sleep();
    return (input as { text: string | null }).text;
  },
}, { debug });

const describe = (name: string, v: Value): Variable => {
  const empty = children(v).next().done;
  return { name, value: preview(v), ref: empty ? 0 : handles.push({ [Symbol.iterator]: () => children(v) }) };
};

function answer(q: Question): unknown {
  switch (q.type) {
    case "stack":
      return vm.inspect().map((f): StackFrame => {
        const { line, col } = locate(f.source.text, f.pos);
        return { name: f.name, file: f.source.name, line, column: col };
      });
    case "scopes": return variableGroups(vm, q.level, program).map(({ title, variables }) => ({ name: title, ref: handles.push(variables) }));
    case "variables": {
      const out: Variable[] = [];
      for (const [name, v] of handles[q.ref - 1] ?? []) {
        if (out.length >= MAX_CHILDREN) { out.push({ name: "……", value: `只顯示前 ${MAX_CHILDREN} 個`, ref: 0 }); break; }
        out.push(describe(name, v));
      }
      return out;
    }
    case "evaluate": return describe("", vm.evaluate(q.text, q.level));
  }
}

function drain(): void {
  Atomics.store(flag, 0, 0);
  for (let m; (m = receiveMessageOnPort(port)); ) {
    const c = m.message as Command;
    switch (c.type) {
      case "step": step = c.step; break;
      case "pause": debug_.pause(); break;
      case "breakpoints": debug_.setBreakpoints(c.file, c.list); break;
      case "input": input = { text: c.text }; break;
      case "ask":
        try {
          send({ type: "answer", id: c.id, result: answer(c.question) });
        } catch (e) {
          send({ type: "answer", id: c.id, error: e instanceof MoyuError ? e.message : String(e) });
        }
    }
  }
}

function sleep(): void {
  Atomics.wait(flag, 0, 0);
  drain();
}

const debug_ = new Debugger(vm, (reason) => {
  flush();
  handles = [];
  step = null;
  send({ type: "stopped", reason });
  while (!step) sleep();
  return step;
}, stopOnEntry ? "步入" : "繼續");
for (const [file, list] of breakpoints) debug_.setBreakpoints(file, list);

// 每個敘述前先看看有沒有新指令（暫停、修改中斷點），再決定要不要停
const check = vm.onStatement!;
vm.onStatement = () => {
  if (Atomics.load(flag, 0)) drain();
  check();
};

let error: string | null = null;
try {
  vm.run(source, program);
} catch (e) {
  error = e instanceof MoyuError ? formatError(source, e) : `墨語本身出了問題：${String(e)}`;
}
flush();
send({ type: "end", error });
port.close();
