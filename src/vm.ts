import { NativeError, globals, range, text, toKey, type Host } from "./builtins.ts";
import { Compiler, Globals, type Options } from "./compiler.ts";
import { MoyuError, type Source } from "./errors.ts";
import { parse } from "./parser.ts";
import {
  Iter, arithmetic, arrange, checkArgs, contains, findMethod, getExport, getIndex, getMember, iterate, order,
  setIndex, setMember, superMethod, unpackDict, unpackList,
} from "./runtime.ts";
import { Bound, Cell, Class, Func, Instance, Native, equal, show, typeName, type Dict, type Proto, type Value } from "./values.ts";

const MAX_FRAMES = 10_000;
/** 內建函式回呼（例如「轉換」）會用到 JavaScript 自己的堆疊，所以上限小得多 */
const MAX_REENTRY = 150;

interface Frame { fn: Func; ip: number; base: number; scope: number }
interface Handler { frames: number; sp: number; ip: number }

/** 除錯器看到的一層呼叫；[0] 是最內層 */
export interface FrameView {
  name: string;
  pos: number;
  source: Source;
  locals: Map<string, Value>;
  captured: Map<string, Value>;
}

export interface TestResult { name: string; error: MoyuError | null }

export class VM {
  private tests: Func[] = [];
  /** 除錯模式下，每個敘述執行前都會呼叫 */
  onStatement: (() => void) | null = null;
  private host: Host;
  private debug: boolean;
  private modules = new Map<string, Dict | "載入中">();
  private globals = new Globals();
  private builtins: Map<string, Value>;
  /** 除了 Value，也會放走訪狀態與「未設定」（undefined） */
  private stack: any[] = [];
  private sp = 0;
  private frames: Frame[] = [];
  private handlers: Handler[] = [];
  /** 還指向堆疊的捕獲變數，依槽位由小到大排列 */
  private open: Cell[] = [];
  private reentry = 0;

  constructor(host: Host, options: { debug?: boolean } = {}) {
    this.host = host;
    this.debug = options.debug ?? false;
    this.builtins = globals(host);
  }

  compile(text: string, name = "", globals = this.globals, report?: Options["report"]): Proto {
    const source = { name, text };
    globals.prune();
    try {
      return new Compiler(source, globals, this.builtins, { debug: this.debug, ...(report && { report }) }).program(parse(text));
    } catch (e) {
      const err = e instanceof RangeError ? new MoyuError("語法錯誤", "程式的巢狀太深了", 0) : e;
      if (err instanceof MoyuError) err.source = source;
      throw err;
    }
  }

  /** 執行程式裡登記的「測試」；要先 run() 過 */
  runTests(report: (r: TestResult) => void): void {
    for (const fn of this.tests) {
      let error: MoyuError | null = null;
      this.sp = 0;
      this.frames = [];
      this.handlers = [];
      this.open = [];
      try {
        this.call(fn, []);
      } catch (e) {
        if (!(e instanceof MoyuError)) throw e;
        error = e;
      }
      report({ name: fn.name, error });
    }
  }

  // ── 除錯 ──────────────────────────────────────────────

  get depth(): number { return this.frames.length; }

  /** 目前敘述的位置；比 inspect() 便宜，每一步都能呼叫 */
  get current(): { pos: number; source: Source } {
    const { fn, ip } = this.frames.at(-1)!;
    return { pos: fn.proto.positions[ip - 1]!, source: fn.proto.source };
  }

  inspect(): FrameView[] {
    return this.frames.map(({ fn, ip, base, scope }): FrameView => {
      const { proto, cells } = fn;
      const locals = new Map<string, Value>();
      for (const { name, slot } of proto.scopes[scope] ?? []) {
        const v = this.stack[base + slot];
        if (v !== undefined) locals.set(name, v);
      }
      const captured = new Map<string, Value>();
      cells.forEach((c, i) => {
        const v = c.open ? this.stack[c.slot] : c.value;
        if (v !== undefined && proto.captureNames[i] !== "上層") captured.set(proto.captureNames[i]!, v);
      });
      return { name: proto.name, pos: proto.positions[ip - 1]!, source: proto.source, locals, captured };
    }).reverse();
  }

  /** 主程式的全域變數（不含內建） */
  globalVariables(): Map<string, Value> {
    const out = new Map<string, Value>();
    for (const [name, { index }] of this.globals.slots) {
      const v = this.globals.values[index];
      if (v !== undefined) out.set(name, v);
    }
    return out;
  }

  /** 停下來的時候，在某一層呼叫裡計算運算式 */
  evaluate(text: string, level = 0): Value {
    const body = parse(text, true);
    if (body.length !== 1 || body[0]!.type !== "expr") throw new MoyuError("語法錯誤", "這裡只能輸入一個運算式", 0);
    const view = this.inspect()[level];
    const scope = new Map([...(view?.captured ?? []), ...(view?.locals ?? [])]);
    const proto = new Compiler({ name: "查看", text }, this.globals, this.builtins).watch(body[0]!.expr, [...scope.keys()]);
    const hook = this.onStatement;
    this.onStatement = null;
    try {
      return this.call(new Func(proto, []), [...scope.values()]);
    } finally {
      this.onStatement = hook;
    }
  }

  // ── 模組 ──────────────────────────────────────────────

  private load(path: string, from: string): Dict {
    if (!this.host.load) throw new NativeError("這個環境不支援「匯入」，請改用命令列或 VS Code 執行");
    const { name, text } = this.host.load(path, from);
    const known = this.modules.get(name);
    if (known === "載入中") throw new NativeError(`「${path}」和其他模組互相匯入，形成了循環`);
    if (known) return known;
    this.modules.set(name, "載入中");
    try {
      const globals = new Globals(this.globals);
      this.call(new Func(this.compile(text, name, globals), []), []);
      // 底線開頭的名稱是模組私有的
      const exports: Dict = new Map();
      for (const [key, { index }] of globals.slots) {
        const v = globals.values[index];
        if (v !== undefined && !key.startsWith("_")) exports.set(key, v);
      }
      this.modules.set(name, exports);
      return exports;
    } finally {
      if (this.modules.get(name) === "載入中") this.modules.delete(name);
    }
  }

  /** 回傳最後一個運算式的值；最後不是運算式時回傳「空」 */
  run(source: string, name = ""): Value {
    if (name) this.modules.set(name, "載入中");
    const main = this.compile(source, name);
    this.stack = [];
    this.frames = [];
    this.handlers = [];
    this.open = [];
    this.tests = [];
    this.sp = this.reentry = 0;
    return this.call(new Func(main, []), []);
  }

  /** 從外部或內建函式呼叫一個值，直到它回傳 */
  private call = (fn: Value, args: Value[]): Value => {
    if (fn instanceof Native) {
      checkArgs(fn.name, fn.min, fn.max, args.length);
      return fn.run(args, this.call);
    }
    if (fn instanceof Bound) {
      args = [fn.self, ...args];
      fn = fn.fn;
    } else if (fn instanceof Class) {
      const self = new Instance(fn);
      const make = fn.find("建立");
      if (!make) {
        checkArgs(fn.name, 0, 0, args.length);
        return self;
      }
      args = [self, ...args];
      fn = make;
    }
    if (this.reentry >= MAX_REENTRY) throw new NativeError("函式互相呼叫太多層了，是不是忘了寫結束條件？");
    const sp = this.sp;
    this.stack[this.sp++] = fn;
    for (const a of args) this.stack[this.sp++] = a;
    this.reentry++;
    try {
      const { base, fn: f } = this.enter(fn, args.length, this.sp);
      this.sp = base + f.proto.slots;
      return this.loop(this.frames.length - 1);
    } finally {
      this.reentry--;
      this.sp = sp;
    }
  };

  private enter(fn: Value, argc: number, sp: number): Frame {
    if (!(fn instanceof Func)) throw new NativeError(`${typeName(fn)}不是函式，不能呼叫`);
    if (this.frames.length >= MAX_FRAMES) {
      throw new NativeError(`「${fn.name}」遞迴太深（超過 ${MAX_FRAMES} 層），是不是忘了寫結束條件？`);
    }
    if (argc !== fn.proto.slots || fn.proto.rest) arrange(fn.proto, this.stack, sp - argc, argc);
    const frame = { fn, ip: 0, base: sp - argc, scope: -1 };
    this.frames.push(frame);
    return frame;
  }

  private capture(slot: number): Cell {
    let i = this.open.length;
    while (i > 0 && this.open[i - 1]!.slot > slot) i--;
    if (i > 0 && this.open[i - 1]!.slot === slot) return this.open[i - 1]!;
    const cell = new Cell(slot);
    this.open.splice(i, 0, cell);
    return cell;
  }

  /** 槽位 from 以上即將消失，把被捕獲的值搬進 Cell */
  private close(from: number): void {
    while (this.open.length && this.open.at(-1)!.slot >= from) {
      const cell = this.open.pop()!;
      cell.value = this.stack[cell.slot];
      cell.open = false;
    }
  }

  private toMoyu(e: unknown, pos: number): MoyuError {
    let err: MoyuError;
    if (e instanceof MoyuError) {
      if (e.pos >= 0) return e;
      err = e;
      err.pos = pos;
    } else if (e instanceof NativeError) err = new MoyuError("執行錯誤", e.message, pos);
    else if (e instanceof RangeError) err = new MoyuError("執行錯誤", "資料太大或巢狀太深，記憶體不夠用了", pos);
    else throw e;
    err.source = this.frames.at(-1)!.fn.proto.source;
    for (let i = this.frames.length - 1; i > 0; i--) {
      const caller = this.frames[i - 1]!;
      err.trace.push({ name: this.frames[i]!.fn.name, pos: caller.fn.proto.positions[caller.ip - 1]!, source: caller.fn.proto.source });
    }
    return err;
  }

  /** 執行到堆疊框剩下 floor 個為止 */
  private loop(floor: number): Value {
    const stack = this.stack;
    const values = this.globals.values;
    let frame = this.frames.at(-1)!;
    let { ip, base } = frame;
    let code = frame.fn.proto.code;
    let constants = frame.fn.proto.constants as any[];
    let sp = this.sp;
    /** 除了指令寫的參數以外，另外放上堆疊的參數個數（「自己」或展開的清單） */
    let extra = 0;

    for (;;) {
      try {
        for (;;) {
          switch (code[ip++]) {
            case 0: /* 常數 */ stack[sp++] = constants[code[ip++]!]; break;
            case 1: /* 取區域 */ stack[sp++] = stack[base + code[ip++]!]; break;
            case 2: /* 設區域 */ stack[base + code[ip++]!] = stack[--sp]; break;
            case 3: /* 取捕獲 */ {
              const c = frame.fn.cells[code[ip++]!]!;
              const v = c.open ? stack[c.slot] : c.value;
              if (v === undefined) throw new NativeError("這個變數還沒有值，它的宣告還沒執行到");
              stack[sp++] = v;
              break;
            }
            case 4: /* 設捕獲 */ {
              const c = frame.fn.cells[code[ip++]!]!;
              if ((c.open ? stack[c.slot] : c.value) === undefined) throw new NativeError("這個變數還沒宣告完成，不能改變它的值");
              if (c.open) stack[c.slot] = stack[--sp];
              else c.value = stack[--sp];
              break;
            }
            case 5: /* 取全域 */ {
              const v = values[code[ip++]!];
              if (v === undefined) throw new NativeError(`「${this.globals.names[code[ip - 1]!]}」還沒有值，它的宣告還沒執行到`);
              stack[sp++] = v;
              break;
            }
            case 6: /* 設全域 */ values[code[ip++]!] = stack[--sp]; break;
            case 7: /* 丟棄 */ sp--; break;
            case 8: /* 複製 */ stack[sp] = stack[sp - 1]; sp++; break;
            case 9: /* 複製二 */ stack[sp] = stack[sp - 2]; stack[sp + 1] = stack[sp - 1]; sp += 2; break;
            case 10: /* 離開區塊 */
              sp -= code[ip++]!;
              if (this.open.length) this.close(sp);
              break;
            case 11: /* 加 */ {
              const b = stack[--sp], a = stack[sp - 1];
              const r = typeof a === "number" && typeof b === "number" ? a + b : NaN;
              if (r - r === 0) stack[sp - 1] = r;
              else if ((typeof a === "string" && b instanceof Instance) || (a instanceof Instance && typeof b === "string")) {
                frame.ip = ip;
                this.sp = sp + 1;
                stack[sp - 1] = text(a, this.call) + text(b, this.call);
              } else stack[sp - 1] = arithmetic("+", a, b);
              break;
            }
            case 12: /* 減 */ {
              const b = stack[--sp], a = stack[sp - 1];
              const r = typeof a === "number" && typeof b === "number" ? a - b : NaN;
              stack[sp - 1] = r - r === 0 ? r : arithmetic("-", a, b);
              break;
            }
            case 13: /* 乘 */ {
              const b = stack[--sp], a = stack[sp - 1];
              const r = typeof a === "number" && typeof b === "number" ? a * b : NaN;
              stack[sp - 1] = r - r === 0 ? r : arithmetic("*", a, b);
              break;
            }
            case 14: /* 除 */ {
              const b = stack[--sp], a = stack[sp - 1];
              const r = typeof a === "number" && typeof b === "number" ? a / b : NaN;
              stack[sp - 1] = r - r === 0 ? r : arithmetic("/", a, b);
              break;
            }
            case 15: /* 餘 */ {
              const b = stack[--sp], a = stack[sp - 1];
              stack[sp - 1] = typeof a === "number" && typeof b === "number" && a >= 0 && b > 0 ? a % b : arithmetic("%", a, b);
              break;
            }
            case 16: /* 次方 */ sp--; stack[sp - 1] = arithmetic("**", stack[sp - 1], stack[sp]); break;
            case 17: /* 等於 */ sp--; stack[sp - 1] = equal(stack[sp - 1], stack[sp]); break;
            case 18: /* 不等於 */ sp--; stack[sp - 1] = !equal(stack[sp - 1], stack[sp]); break;
            case 19: /* 小於 */ {
              const b = stack[--sp], a = stack[sp - 1];
              stack[sp - 1] = typeof a === "number" && typeof b === "number" ? a < b : order("<", a, b) < 0;
              break;
            }
            case 20: /* 小於等於 */ {
              const b = stack[--sp], a = stack[sp - 1];
              stack[sp - 1] = typeof a === "number" && typeof b === "number" ? a <= b : order("<=", a, b) <= 0;
              break;
            }
            case 21: /* 大於 */ {
              const b = stack[--sp], a = stack[sp - 1];
              stack[sp - 1] = typeof a === "number" && typeof b === "number" ? a > b : order(">", a, b) > 0;
              break;
            }
            case 22: /* 大於等於 */ {
              const b = stack[--sp], a = stack[sp - 1];
              stack[sp - 1] = typeof a === "number" && typeof b === "number" ? a >= b : order(">=", a, b) >= 0;
              break;
            }
            case 23: /* 範圍 */ sp--; stack[sp - 1] = range(stack[sp - 1], stack[sp]); break;
            case 24: /* 負 */ {
              const v = stack[sp - 1];
              if (typeof v !== "number") throw new NativeError(`只有數字能加負號，但拿到的是${typeName(v)}`);
              stack[sp - 1] = -v;
              break;
            }
            case 25: /* 非 */ { const v = stack[sp - 1]; stack[sp - 1] = v === false || v === null; break; }
            case 26: /* 跳躍 */ ip = code[ip]!; break;
            case 27: /* 假則跳 */ { const v = stack[--sp]; ip = v === false || v === null ? code[ip]! : ip + 1; break; }
            case 28: /* 假則留跳 */ {
              const v = stack[sp - 1];
              if (v === false || v === null) ip = code[ip]!;
              else { sp--; ip++; }
              break;
            }
            case 29: /* 真則留跳 */ {
              const v = stack[sp - 1];
              if (v === false || v === null) { sp--; ip++; }
              else ip = code[ip]!;
              break;
            }
            case 30: /* 建清單 */ {
              const start = sp - code[ip++]!;
              stack[start] = stack.slice(start, sp);
              sp = start + 1;
              break;
            }
            case 31: /* 建字典 */ {
              const start = sp - 2 * code[ip++]!;
              const d = new Map<string, Value>();
              for (let i = start; i < sp; i += 2) d.set(toKey(stack[i]), stack[i + 1]);
              stack[start] = d;
              sp = start + 1;
              break;
            }
            case 32: /* 建字串 */ {
              const start = sp - code[ip++]!;
              let out = "";
              frame.ip = ip;
              this.sp = sp;
              for (let i = start; i < sp; i++) out += text(stack[i], this.call);
              stack[start] = out;
              sp = start + 1;
              break;
            }
            case 33: /* 建函式 */ {
              const proto = constants[code[ip++]!] as Proto;
              stack[sp++] = new Func(proto, proto.captures.map((c) => (c.index < 0 ? Object.assign(new Cell(-1), { open: false }) : c.local ? this.capture(base + c.index) : frame.fn.cells[c.index]!)));
              break;
            }
            case 34: /* 取索引 */ {
              const i = stack[--sp], o = stack[sp - 1];
              stack[sp - 1] = getIndex(o, i);
              break;
            }
            case 35: /* 設索引 */ sp -= 3; setIndex(stack[sp], stack[sp + 1], stack[sp + 2]); break;
            case 36: /* 取欄位 */ stack[sp - 1] = getMember(stack[sp - 1], constants[code[ip++]!]); break;
            case 37: /* 設欄位 */ sp -= 2; setMember(stack[sp], constants[code[ip++]!], stack[sp + 1]); break;
            case 39: /* 呼叫方法 */ {
              const name = constants[code[ip++]!] as string;
              const at = sp - code[ip]! - 1;
              const object = stack[at];
              let field = object instanceof Map ? object.get(name) : undefined;
              if (object instanceof Instance) {
                field = object.fields.get(name);
                if (field === undefined && (field = object.cls.find(name))) {
                  for (let i = sp++; i > at + 1; i--) stack[i] = stack[i - 1];
                  stack[at + 1] = object;
                  extra = 1;
                }
              }
              if (field === undefined) {
                const m = findMethod(object, name);
                const argc = code[ip++]!;
                checkArgs(name, m.min, m.max, argc);
                frame.ip = ip;
                this.sp = sp;
                stack[at] = m.run(stack.slice(at, sp), this.call);
                sp = at + 1;
                break;
              }
              stack[at] = field;
            }
            // 欄位裡放的是函式：接著當成一般呼叫
            case 38: /* 呼叫 */ {
              let argc = code[ip++]! + extra;
              extra = 0;
              const at = sp - argc - 1;
              let fn = stack[at];
              frame.ip = ip;
              if (fn instanceof Native) {
                checkArgs(fn.name, fn.min, fn.max, argc);
                this.sp = sp;
                stack[at] = fn.run(stack.slice(at + 1, sp), this.call);
                sp = at + 1;
                break;
              }
              if (fn instanceof Bound || fn instanceof Class) {
                const self = fn instanceof Bound ? fn.self : new Instance(fn);
                const method = fn instanceof Bound ? fn.fn : fn.find("建立");
                if (!method) {
                  checkArgs(fn.name, 0, 0, argc);
                  stack[at] = self;
                  break;
                }
                for (let i = sp++; i > at + 1; i--) stack[i] = stack[i - 1];
                stack[at + 1] = self;
                fn = method;
                argc++;
              }
              frame = this.enter(fn, argc, sp);
              ip = 0;
              base = frame.base;
              sp = base + frame.fn.proto.slots;
              code = frame.fn.proto.code;
              constants = frame.fn.proto.constants;
              break;
            }
            case 40: /* 回傳 */ {
              const result = stack[sp - 1];
              if (this.open.length) this.close(base);
              const hs = this.handlers;
              while (hs.length && hs[hs.length - 1]!.frames === this.frames.length) hs.pop();
              this.frames.pop();
              if (this.frames.length === floor) return result;
              sp = base;
              stack[sp - 1] = result;
              frame = this.frames[this.frames.length - 1]!;
              ip = frame.ip;
              base = frame.base;
              code = frame.fn.proto.code;
              constants = frame.fn.proto.constants;
              break;
            }
            case 41: /* 走訪 */ stack[sp - 1] = iterate(stack[sp - 1]); break;
            case 42: /* 走訪範圍 */ {
              const b = stack[--sp], a = stack[sp - 1];
              if (!Number.isInteger(a) || !Number.isInteger(b)) range(a, b); // 產生錯誤訊息
              stack[sp - 1] = new Iter(null, null, a, b + 1);
              break;
            }
            case 43: /* 下一個 */ {
              const count = code[ip++]!;
              const it = stack[sp - 1] as Iter;
              const i = it.i;
              if (i >= it.end || (it.items && i >= it.items.length)) { ip = code[ip]!; break; }
              it.i++;
              ip++;
              const value = it.items ? it.items[i] : i;
              if (count === 2) {
                stack[sp++] = it.keys ? it.keys[i] : it.items ? i : i - it.start;
                stack[sp++] = value;
              } else stack[sp++] = it.keys ? it.keys[i] : value;
              break;
            }
            case 44: /* 檢查次數 */ {
              const n = stack[sp - 1];
              if (!Number.isInteger(n) || n < 0) throw new NativeError(`重複的次數必須是 0 以上的整數，但拿到的是 ${show(n, true)}`);
              break;
            }
            case 45: /* 下一次 */ if (stack[sp - 1]-- > 0) ip++; else ip = code[ip]!; break;
            case 46: /* 嘗試 */ this.handlers.push({ frames: this.frames.length, sp, ip: code[ip++]! }); break;
            case 47: /* 結束嘗試 */ this.handlers.pop(); break;
            case 48: /* 拋出 */ { const v = stack[--sp]; throw new MoyuError("未捕捉的錯誤", show(v), -1, v); }
            case 49: /* 無分支 */ throw new NativeError(`「匹配」沒有任何分支符合 ${show(stack[sp - 1], true)}；可以加上「其他 => ……」`);
            case 50: /* 未設定 */ for (let n = code[ip++]!; n > 0; n--) stack[sp++] = undefined; break;
            case 51: /* 改全域 */ {
              const i = code[ip++]!;
              if (values[i] === undefined) throw new NativeError(`「${this.globals.names[i]}」還沒宣告完成，不能改變它的值`);
              values[i] = stack[--sp];
              break;
            }
            case 52: /* 敘述 */
              frame.scope = code[ip++]!;
              if (this.onStatement) {
                frame.ip = ip;
                this.sp = sp;
                this.onStatement();
              }
              break;
            case 53: /* 非空留跳 */ if (stack[sp - 1] === null) { sp--; ip++; } else ip = code[ip]!; break;
            case 54: /* 屬於 */ sp--; stack[sp - 1] = contains(stack[sp - 1], stack[sp]); break;
            case 55: /* 在範圍 */ {
              sp -= 2;
              const v = stack[sp - 1], a = stack[sp], b = stack[sp + 1];
              if (typeof a !== "number" || typeof b !== "number") throw new NativeError("匹配範圍的起點和終點必須是數字");
              stack[sp - 1] = typeof v === "number" && v >= a && v <= b;
              break;
            }
            case 56: /* 預設 */ if (stack[base + code[ip]!] === undefined) ip += 2; else ip = code[ip + 1]!; break;
            case 57: /* 檢查展開 */ {
              const v = stack[sp - 1];
              if (!Array.isArray(v)) throw new NativeError(`「...」只能展開清單，但拿到的是${typeName(v)}`);
              break;
            }
            case 58: /* 串接清單 */ {
              const start = sp - code[ip++]!;
              stack[start] = (stack.slice(start, sp) as Value[][]).flat(1);
              sp = start + 1;
              break;
            }
            case 59: /* 展開 */ {
              const items = stack[--sp] as Value[];
              if (items.length > 50_000) throw new NativeError("展開的參數太多了");
              for (const x of items) stack[sp++] = x;
              extra = items.length;
              break;
            }
            case 60: /* 拆清單 */ {
              const items = unpackList(stack[--sp], code[ip]!, code[ip + 1] === 1);
              ip += 2;
              for (const x of items) stack[sp++] = x;
              break;
            }
            case 61: /* 拆字典 */ for (const x of unpackDict(stack[--sp], constants[code[ip++]!])) stack[sp++] = x; break;
            case 62: /* 存索引 */ sp -= 3; setIndex(stack[sp + 1], stack[sp + 2], stack[sp]); break;
            case 63: /* 存欄位 */ sp -= 2; setMember(stack[sp + 1], constants[code[ip++]!], stack[sp]); break;
            case 64: /* 建類別 */ {
              const name = constants[code[ip++]!] as string;
              const start = sp - code[ip++]!;
              const parent = stack[start - 1];
              if (parent !== null && !(parent instanceof Class)) throw new NativeError(`「繼承」後面必須是類別，但拿到的是${typeName(parent)}`);
              const methods = stack.slice(start, sp) as Func[];
              for (const m of methods) m.proto.captures.forEach((c, i) => { if (c.index < 0) m.cells[i]!.value = parent; });
              stack[start - 1] = new Class(name, parent, new Map(methods.map((m) => [m.name, m])));
              sp = start;
              break;
            }
            case 65: /* 取上層 */ sp--; stack[sp - 1] = superMethod(stack[sp - 1], stack[sp], constants[code[ip++]!]); break;
            case 66: /* 匯入 */ {
              const path = constants[code[ip++]!] as string;
              frame.ip = ip;
              this.sp = sp;
              stack[sp] = this.load(path, frame.fn.proto.source.name);
              sp++;
              break;
            }
            case 67: /* 取匯出 */ stack[sp - 1] = getExport(stack[sp - 1], constants[code[ip++]!]); break;
            case 68: /* 登記測試 */ this.tests.push(stack[--sp]); break;
            default: throw new Error(`未知的指令 ${code[ip - 1]}`);
          }
        }
      } catch (e) {
        frame.ip = ip;
        const err = this.toMoyu(e, frame.fn.proto.positions[ip - 1]!);
        const h = this.handlers.at(-1);
        // 處理者在更外層（隔著內建函式）：交給外層的 loop
        if (!h || h.frames <= floor) {
          this.close(this.frames[floor]!.base);
          this.frames.length = floor;
          throw err;
        }
        this.handlers.pop();
        this.close(h.sp);
        this.frames.length = h.frames;
        frame = this.frames.at(-1)!;
        ({ base } = frame);
        code = frame.fn.proto.code;
        constants = frame.fn.proto.constants;
        ip = h.ip;
        sp = h.sp;
        extra = 0;
        stack[sp++] = err.payload === undefined ? err.message : err.payload;
      }
    }
  }
}
