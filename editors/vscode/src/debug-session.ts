import { readFileSync, realpathSync } from "node:fs";
import { basename } from "node:path";
import { Worker } from "node:worker_threads";
import { snapLine, statementLines, type Breakpoint } from "../../../src/debugger.ts";
import type { Command, Event, Question, Setup, StackFrame, Variable } from "./debug-worker.ts";

/** Debug Adapter Protocol 的訊息；只描述用得到的部分 */
export interface Message {
  type: string;
  seq?: number;
  command?: string;
  arguments?: any;
  [key: string]: unknown;
}

const REASON = { 開始: "entry", 步進: "step", 中斷點: "breakpoint", 暫停: "pause" } as const;
const THREAD = 1;

const realpath = (p: string): string => {
  try { return realpathSync(p); } catch { return p; }
};

/** 一次除錯工作。負責在編輯器的協定與執行程式的執行緒之間傳話 */
export class DebugSession {
  private send: (m: Message) => void;
  private input: (prompt: string) => Promise<string | null>;
  private seq = 1;
  private worker: Worker | null = null;
  private flag = new Int32Array(new SharedArrayBuffer(4));
  private breakpoints = new Map<string, Breakpoint[]>();
  private launch: { program: string; stopOnEntry?: boolean; noDebug?: boolean } | null = null;
  private asking = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private asked = 0;
  private ended = false;

  constructor(send: (m: Message) => void, input: (prompt: string) => Promise<string | null>) {
    this.send = send;
    this.input = input;
  }

  async handle(request: Message): Promise<void> {
    if (request.type !== "request") return;
    const reply = (extra: object) => this.send({ seq: this.seq++, type: "response", request_seq: request.seq, command: request.command, ...extra });
    try {
      const body = await this.answer(request.command!, request.arguments ?? {});
      reply({ success: true, body });
      if (request.command === "initialize") this.event("initialized");
      if (request.command === "configurationDone") this.start();
    } catch (e) {
      reply({ success: false, message: (e as Error).message });
    }
  }

  dispose(): void {
    this.ended = true;
    void this.worker?.terminate();
    this.worker = null;
    for (const { reject } of this.asking.values()) reject(new Error("程式已經結束"));
    this.asking.clear();
  }

  private event(event: string, body: object = {}): void { this.send({ seq: this.seq++, type: "event", event, body }); }

  private post(c: Command): void {
    if (!this.worker) return;
    this.worker.postMessage(c);
    Atomics.store(this.flag, 0, 1);
    Atomics.notify(this.flag, 0);
  }

  private ask<T>(question: Question): Promise<T> {
    if (!this.worker) return Promise.reject(new Error("程式沒有在執行"));
    const id = ++this.asked;
    return new Promise<T>((resolve, reject) => {
      this.asking.set(id, { resolve, reject });
      this.post({ type: "ask", id, question });
    });
  }

  private async answer(command: string, args: any): Promise<object | undefined> {
    switch (command) {
      case "initialize":
        return { supportsConfigurationDoneRequest: true, supportsConditionalBreakpoints: true, supportsEvaluateForHovers: true, supportsTerminateRequest: true };
      case "launch":
        if (typeof args.program !== "string") throw new Error("launch.json 需要設定 program");
        try {
          readFileSync(args.program);
        } catch {
          throw new Error(`讀不到檔案：${args.program}`);
        }
        this.launch = args;
        return;
      case "setBreakpoints": return this.setBreakpoints(args);
      case "setExceptionBreakpoints":
      case "configurationDone": return;
      case "threads": return { threads: [{ id: THREAD, name: "主程式" }] };
      case "stackTrace": {
        const all = await this.ask<StackFrame[]>({ type: "stack" });
        const start = args.startFrame ?? 0;
        const page = all.slice(start, args.levels ? start + args.levels : undefined);
        return {
          totalFrames: all.length,
          stackFrames: page.map((f, i) => ({ id: start + i + 1, name: f.name, line: f.line, column: f.column, source: { name: basename(f.file), path: f.file } })),
        };
      }
      case "scopes": {
        const scopes = await this.ask<{ name: string; ref: number }[]>({ type: "scopes", level: args.frameId - 1 });
        return { scopes: scopes.map((s) => ({ name: s.name, variablesReference: s.ref, expensive: false })) };
      }
      case "variables": {
        const variables = await this.ask<Variable[]>({ type: "variables", ref: args.variablesReference });
        return { variables: variables.map((v) => ({ name: v.name, value: v.value, variablesReference: v.ref })) };
      }
      case "evaluate": {
        const v = await this.ask<Variable>({ type: "evaluate", level: (args.frameId ?? 1) - 1, text: args.expression });
        return { result: v.value, variablesReference: v.ref };
      }
      case "continue": this.post({ type: "step", step: "繼續" }); return { allThreadsContinued: true };
      case "next": return this.post({ type: "step", step: "步過" }) as undefined;
      case "stepIn": return this.post({ type: "step", step: "步入" }) as undefined;
      case "stepOut": return this.post({ type: "step", step: "步出" }) as undefined;
      case "pause": return this.post({ type: "pause" }) as undefined;
      case "terminate":
      case "disconnect":
        if (!this.ended) {
          this.dispose();
          this.event("terminated");
        }
        return;
      default: throw new Error(`不支援的要求：${command}`);
    }
  }

  private setBreakpoints(args: { source: { path?: string }; breakpoints?: Breakpoint[] }): object {
    const file = realpath(args.source.path ?? "");
    const wanted = args.breakpoints ?? [];
    let text = "";
    try { text = readFileSync(file, "utf8"); } catch { /* 還沒存檔的檔案不能放中斷點 */ }
    const lines = statementLines(text);
    const list: Breakpoint[] = [];
    const breakpoints = wanted.map(({ line, condition }) => {
      const real = snapLine(lines, line);
      if (real === null) return { verified: false, line, message: "這裡之後沒有可以執行的程式，或程式有語法錯誤" };
      list.push({ line: real, ...(condition && { condition }) });
      return { verified: true, line: real };
    });
    this.breakpoints.set(file, list);
    this.post({ type: "breakpoints", file, list });
    return { breakpoints };
  }

  private start(): void {
    if (!this.launch || this.ended) return;
    const program = realpath(this.launch.program);
    const debug = !this.launch.noDebug;
    const workerData: Setup = {
      flag: this.flag, program, source: readFileSync(program, "utf8"), debug,
      stopOnEntry: debug && (this.launch.stopOnEntry ?? false),
      breakpoints: debug ? [...this.breakpoints] : [],
    };
    const file = `./debug-worker${import.meta.url.endsWith(".ts") ? ".ts" : ".js"}`;
    const worker = new Worker(new URL(file, import.meta.url), { workerData });
    this.worker = worker;
    worker.on("message", (e: Event) => { if (this.worker === worker) this.receive(e); });
    worker.on("error", (e) => { if (this.worker === worker) this.finish(`墨語本身出了問題：${String(e)}`); });
  }

  private receive(e: Event): void {
    switch (e.type) {
      case "output": return this.event("output", { category: "stdout", output: e.text });
      case "stopped": return this.event("stopped", { reason: REASON[e.reason], threadId: THREAD, allThreadsStopped: true });
      case "input":
        void this.input(e.prompt).then((text) => {
          this.event("output", { category: "stdout", output: `${e.prompt}${text ?? ""}\n` });
          this.post({ type: "input", text });
        });
        return;
      case "answer": {
        const waiting = this.asking.get(e.id);
        this.asking.delete(e.id);
        if (e.error === undefined) waiting?.resolve(e.result);
        else waiting?.reject(new Error(e.error));
        return;
      }
      case "end": return this.finish(e.error);
    }
  }

  private finish(error: string | null): void {
    if (this.ended) return;
    this.dispose();
    if (error) this.event("output", { category: "stderr", output: error + "\n" });
    this.event("exited", { exitCode: error ? 1 : 0 });
    this.event("terminated");
  }
}
