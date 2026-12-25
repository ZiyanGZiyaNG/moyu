import { MoyuError, locate, type Source } from "./errors.ts";
import { CODE, OPS } from "./opcodes.ts";
import { Bound, Class, Func, Instance, Native, truthy, type Proto, type Value } from "./values.ts";
import { VM } from "./vm.ts";

export type Step = "繼續" | "步入" | "步過" | "步出";
export type Reason = "開始" | "步進" | "中斷點" | "暫停";

/** 每一行第一個敘述的位置；只有這些行能放中斷點。語法有錯時是空的 */
export function statementLines(text: string): Map<number, number> {
  const lines = new Map<number, number>();
  let main: Proto;
  try {
    main = new VM({ print() {} }, { debug: true }).compile(text, "", undefined, { decls: [], errors: [] });
  } catch (e) {
    if (e instanceof MoyuError) return lines;
    throw e;
  }
  const visit = (p: Proto) => {
    for (let ip = 0; ip < p.code.length; ip += 1 + OPS[p.code[ip]!]![1]) {
      if (p.code[ip] !== CODE["敘述"]) continue;
      const pos = p.positions[ip]!;
      const { line } = locate(text, pos);
      if (pos < (lines.get(line) ?? Infinity)) lines.set(line, pos);
    }
    for (const c of p.constants) if (typeof c === "object" && c !== null && "code" in c) visit(c);
  };
  visit(main);
  return lines;
}

/** 空白行或註解上的中斷點會往下移到最近的敘述；下面沒有敘述時回傳 null */
export function snapLine(lines: Map<number, number>, wanted: number): number | null {
  const later = [...lines.keys()].filter((l) => l >= wanted);
  return later.length ? Math.min(...later) : null;
}

export interface Breakpoint { line: number; condition?: string }

/** 決定程式何時該停下來。真正的「等待使用者」由 wait 負責，它必須是同步的 */
export class Debugger {
  readonly vm: VM;
  private wait: (reason: Reason) => Step;
  private breakpoints = new Map<string, Breakpoint[]>();
  private resolved = new Map<Source, Map<number, string | undefined>>();
  private mode: Step;
  private depth = 0;
  private started = false;
  private pausing = false;

  constructor(vm: VM, wait: (reason: Reason) => Step, first: Step = "步入") {
    this.vm = vm;
    this.wait = wait;
    this.mode = first;
    vm.onStatement = () => this.check();
  }

  pause(): void { this.pausing = true; }

  setBreakpoints(file: string, list: Breakpoint[]): void {
    this.breakpoints.set(file.normalize("NFC"), list);
    this.resolved.clear();
  }

  private stops(source: Source): Map<number, string | undefined> {
    let found = this.resolved.get(source);
    if (!found) {
      found = new Map();
      const list = this.breakpoints.get(source.name.normalize("NFC")) ?? [];
      const lines = list.length ? statementLines(source.text) : new Map<number, number>();
      for (const { line, condition } of list) {
        const real = snapLine(lines, line);
        if (real !== null) found.set(lines.get(real)!, condition);
      }
      this.resolved.set(source, found);
    }
    return found;
  }

  private hit(): boolean {
    const { pos, source } = this.vm.current;
    const stops = this.stops(source);
    if (!stops.has(pos)) return false;
    const condition = stops.get(pos);
    if (!condition?.trim()) return true;
    // 條件寫錯時停下來，比默默略過更容易發現
    try { return truthy(this.vm.evaluate(condition)); } catch { return true; }
  }

  private check(): void {
    const depth = this.vm.depth;
    const arrived = this.mode === "步入" || (this.mode === "步過" && depth <= this.depth) || (this.mode === "步出" && depth < this.depth);
    const reason: Reason | null = this.pausing ? "暫停" : arrived ? (this.started ? "步進" : "開始") : this.hit() ? "中斷點" : null;
    this.started = true;
    if (!reason) return;
    this.pausing = false;
    this.mode = this.wait(reason);
    this.depth = depth;
  }
}

/** 像 show，但長度有上限，不會因為資料很大而變慢 */
export function preview(v: Value, max = 200): string {
  let left = max;
  const add = (s: string): string => {
    const cut = s.length > left ? s.slice(0, Math.max(0, left)) + "……" : s;
    left -= s.length;
    return cut;
  };
  const walk = (x: Value, level: number): string => {
    if (typeof x === "string") return `「${add(x)}」`;
    if (x === null) return add("空");
    if (typeof x === "boolean") return add(x ? "真" : "假");
    if (typeof x === "number") return add(String(x));
    if (x instanceof Func || x instanceof Native || x instanceof Bound) return add(`<函式 ${x.name}>`);
    if (x instanceof Class) return add(`<類別 ${x.name}>`);
    const list = Array.isArray(x);
    const [open, close] = list ? ["[", "]"] : ["{", "}"];
    const name = x instanceof Instance ? `${x.cls.name} ` : "";
    if (level > 4) return `${name}${open}……${close}`;
    const parts: string[] = [];
    for (const [k, item] of children(x)) {
      if (left <= 0) { parts.push("……"); break; }
      parts.push((list ? "" : add(`${k}: `)) + walk(item, level + 1));
    }
    return `${name}${open}${parts.join(", ")}${close}`;
  };
  return walk(v, 0);
}

/** 可以展開的內容；沒有內容的值回傳空的 */
export function* children(v: Value): Generator<[string, Value]> {
  if (Array.isArray(v)) for (let i = 0; i < v.length; i++) yield [String(i), v[i]!];
  else if (v instanceof Map) yield* v;
  else if (v instanceof Instance) yield* v.fields;
}

/** 某一層呼叫看得到的變數，依範圍分組 */
export function variableGroups(vm: VM, level: number, mainSource: string): { title: string; variables: Map<string, Value> }[] {
  const frame = vm.inspect()[level];
  if (!frame) return [];
  const groups = [
    { title: "區域變數", variables: frame.locals },
    { title: "外層變數", variables: frame.captured },
  ];
  if (frame.source.name === mainSource) groups.push({ title: "全域變數", variables: vm.globalVariables() });
  return groups.filter((g) => g.variables.size);
}
