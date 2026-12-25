import type { Host } from "./builtins.ts";
import { preview, variableGroups } from "./debugger.ts";
import { MoyuError, locate } from "./errors.ts";
import type { Shape } from "./turtle.ts";
import { Class, Func } from "./values.ts";
import { VM } from "./vm.ts";

export interface TraceStep {
  line: number;
  /** 由內到外 */
  calls: { name: string; line: number }[];
  groups: { title: string; variables: [name: string, value: string][] }[];
  /** 執行到這一步之前，已經輸出了幾個字 */
  printed: number;
  /** 已經畫了幾筆 */
  drawn: number;
}

export interface Trace {
  steps: TraceStep[];
  output: string;
  shapes: Shape[];
  error: MoyuError | null;
  /** 步數太多，只錄到前面 */
  truncated: boolean;
}

const MAX_CALLS = 20;

/** 把整個程式跑過一遍並記下每一步，之後可以往前也可以往後看 */
export function record(source: string, maxSteps = 2000, input?: Host["input"]): Trace {
  const trace: Trace = { steps: [], output: "", shapes: [], error: null, truncated: false };
  const full = Symbol("步數已滿");
  const vm = new VM({ print: (t) => { trace.output += t + "\n"; }, draw: (s) => trace.shapes.push(s), ...(input && { input }) }, { debug: true });
  vm.onStatement = () => {
    if (trace.steps.length >= maxSteps) throw full;
    const calls = vm.inspect().slice(0, MAX_CALLS).map((f) => ({ name: f.name, line: locate(source, f.pos).line }));
    const groups = variableGroups(vm, 0, "").map(({ title, variables }) => ({
      title,
      // 函式和類別不會變，列出來只會蓋過真正要看的資料
      variables: [...variables].filter(([, v]) => !(v instanceof Func || v instanceof Class)).map(([n, v]): [string, string] => [n, preview(v, 160)]),
    }));
    trace.steps.push({ line: calls[0]!.line, calls, groups: groups.filter((g) => g.variables.length), printed: trace.output.length, drawn: trace.shapes.length });
  };
  try {
    vm.run(source);
  } catch (e) {
    if (e === full) trace.truncated = true;
    else if (e instanceof MoyuError) trace.error = e;
    else throw e;
  }
  return trace;
}
