import type { Expr, FunctionExpr, Name, Stmt, Target } from "./ast.ts";
import { MoyuError, suggest, type Source } from "./errors.ts";
import { CODE, type OpName } from "./opcodes.ts";
import type { Proto, Value } from "./values.ts";

const BINARY: Record<string, OpName> = {
  "+": "加", "-": "減", "*": "乘", "/": "除", "%": "餘", "**": "次方", 到: "範圍", 在: "屬於",
  "==": "等於", "!=": "不等於", "<": "小於", "<=": "小於等於", ">": "大於", ">=": "大於等於",
};
const LOGICAL = { "&&": "假則留跳", "||": "真則留跳", "??": "非空留跳" } as const;

/** 一個名稱的宣告與所有使用位置，給編輯器用 */
export interface Decl {
  name: string;
  kind: "變數" | "常數" | "函式" | "類別" | "參數" | "模組" | "方法";
  pos: number;
  refs: number[];
  /** 函式與方法的寫法，例如「加(甲, 乙)」 */
  signature: string;
  global: boolean;
  /** 名稱同時也是欄位名（令 {姓名} = …）或匯出名（匯入 {甲} 自 …），改名時要特別處理 */
  alias: "欄位" | "匯出" | null;
}

export interface Options {
  /** 在每個敘述前插入「敘述」指令，讓除錯器可以停下來 */
  debug?: boolean;
  /** 給編輯器用：收集宣告，並且遇到名稱錯誤時記下來繼續 */
  report?: { decls: Decl[]; errors: MoyuError[] };
}

interface Local {
  name: string;
  constant: boolean;
  /** 已經執行過宣告。同一個函式裡，宣告之前看不到這個名字 */
  declared: boolean;
  decl: Decl | null;
}

interface Loop {
  start: number;
  locals: number;
  tries: number;
  breaks: number[];
}

/** 一個模組的全域變數表。所有模組共用同一個 values，只有名稱對照各自獨立 */
export class Globals {
  slots = new Map<string, { index: number; constant: boolean; decl: Decl | null }>();
  values: (Value | undefined)[];
  names: string[];

  constructor(shared?: Globals) {
    this.values = shared?.values ?? [];
    this.names = shared?.names ?? [];
  }

  /** 清掉宣告了卻沒拿到值的名字（上次執行中途失敗），讓使用者可以重新宣告 */
  prune(): void {
    for (const [name, s] of this.slots) if (this.values[s.index] === undefined) this.slots.delete(name);
  }
}

type Ref =
  | { kind: "區域" | "捕獲" | "全域"; index: number; constant: boolean; decl: Decl | null }
  | { kind: "內建"; value: Value };

/** 上層類別不是真的變數，而是建立類別時才填進方法的捕獲槽位 */
const SUPER = -1;

class FunctionState {
  name: string;
  parent: FunctionState | null;
  method: boolean;
  required = 0;
  slots = 0;
  rest = false;
  code: number[] = [];
  positions: number[] = [];
  constants: (Value | Proto)[] = [];
  scopeTable: { name: string; slot: number }[][] = [];
  captures: { local: boolean; index: number; constant: boolean; name: string; decl: Decl | null }[] = [];
  /** 索引就是堆疊槽位；名稱為空字串的是編譯器自己用的 */
  locals: Local[] = [];
  blocks: number[] = [];
  loops: Loop[] = [];
  tries = 0;
  constructor(name: string, parent: FunctionState | null, method = false) {
    this.name = name;
    this.parent = parent;
    this.method = method;
  }
}

interface Declared extends Name { constant: boolean; kind: Decl["kind"]; signature?: string; alias?: Decl["alias"] }

const signature = (f: FunctionExpr, name = f.name): string =>
  `${name}(${f.params.map((p) => (p.rest ? "..." : "") + p.name + (p.value ? " = …" : "")).join(", ")})`;

/** 這個敘述會在目前區塊宣告哪些名稱 */
function declares(s: Stmt): Declared[] {
  switch (s.type) {
    case "let": {
      const fn = s.value.type === "function" ? s.value : null;
      return [{ ...s.name, constant: s.constant, kind: fn ? "函式" : s.constant ? "常數" : "變數", ...(fn && { signature: signature(fn, s.name.name) }) }];
    }
    case "unpack":
      return [...s.names, ...(s.rest ? [{ ...s.rest, short: false }] : [])].map(({ name, pos, short }) => ({
        name, pos, constant: s.constant, kind: s.constant ? "常數" : "變數", alias: short ? "欄位" : null,
      }));
    case "class": {
      const make = s.methods.find((m) => m.name === "建立");
      return [{ ...s.name, constant: true, kind: "類別", signature: make ? signature(make, s.name.name) : `${s.name.name}()` }];
    }
    case "import":
      return s.all ? [{ ...s.all, constant: true, kind: "模組" }] : s.names.map((n) => ({ ...n, constant: true, kind: "常數", alias: "匯出" }));
    default: return [];
  }
}

export class Compiler {
  private fn: FunctionState;
  private source: Source;
  private globals: Globals;
  private builtins: Map<string, Value>;
  private options: Options;
  private declaredGlobals = new Set<string>();

  constructor(source: Source, globals: Globals, builtins: Map<string, Value>, options: Options = {}) {
    this.source = source;
    this.globals = globals;
    this.builtins = builtins;
    this.options = options;
    this.fn = new FunctionState("主程式", null);
  }

  /** 最後一個敘述若是運算式，它的值就是程式的回傳值 */
  program(body: Stmt[]): Proto {
    const old = new Set(this.globals.slots.keys());
    for (const name of old) this.declaredGlobals.add(name);
    const names = body.flatMap(declares);
    this.checkDuplicates(names, old);
    for (const d of names) {
      if (this.globals.slots.has(d.name)) continue;
      const index = this.globals.names.push(d.name) - 1;
      this.globals.values.push(undefined);
      this.globals.slots.set(d.name, { index, constant: d.constant, decl: this.record(d, true) });
    }
    const last = body.at(-1);
    for (const s of last?.type === "expr" ? body.slice(0, -1) : body) this.statement(s);
    if (last?.type === "expr") {
      this.mark(last.pos);
      this.expr(last.expr);
      this.emit("回傳", last.pos);
    }
    return this.finish(last?.pos ?? 0);
  }

  /** 除錯器用：把運算式編成函式，參數是當下看得到的區域變數 */
  watch(e: Expr, names: string[]): Proto {
    for (const name of this.globals.slots.keys()) this.declaredGlobals.add(name);
    const f = new FunctionState("查看", this.fn);
    f.required = f.slots = names.length;
    f.locals = names.map((name) => ({ name, constant: false, declared: true, decl: null }));
    this.fn = f;
    this.expr(e);
    this.emit("回傳", e.pos);
    return this.finish(e.pos);
  }

  // ── 產生指令 ──────────────────────────────────────────

  private emit(op: OpName, pos: number, ...operands: number[]): number {
    const f = this.fn;
    f.code.push(CODE[op], ...operands);
    for (let i = 0; i <= operands.length; i++) f.positions.push(pos);
    return f.code.length - 1;
  }

  /** 除錯模式下，記錄這裡是一個可以停下來的敘述 */
  private mark(pos: number): void {
    if (!this.options.debug) return;
    const visible = new Map<string, number>();
    this.fn.locals.forEach((l, slot) => { if (l.name.trim() && l.name[0] !== " " && l.declared) visible.set(l.name, slot); });
    this.fn.scopeTable.push([...visible].map(([name, slot]) => ({ name, slot })));
    this.emit("敘述", pos, this.fn.scopeTable.length - 1);
  }

  private constant(value: Value | Proto): number {
    const list = this.fn.constants;
    const primitive = value === null || typeof value !== "object";
    const found = primitive ? list.findIndex((x) => Object.is(x, value)) : -1;
    return found >= 0 ? found : list.push(value) - 1;
  }

  private literal(value: Value, pos: number): void { this.emit("常數", pos, this.constant(value)); }

  /** 把先前跳躍指令的目的地填成目前位置 */
  private land(...jumps: number[]): void {
    for (const at of jumps) this.fn.code[at] = this.fn.code.length;
  }

  /** 「建立」一律回傳新物件，也就是槽位 0 的「自己」 */
  private returnDefault(pos: number): void {
    if (this.fn.method && this.fn.name === "建立") this.emit("取區域", pos, 0);
    else this.literal(null, pos);
    this.emit("回傳", pos);
  }

  private finish(pos: number): Proto {
    this.returnDefault(pos);
    const { name, required, slots, rest, method, code, constants, positions, captures, scopeTable } = this.fn;
    return {
      name, required, slots, rest, method, constants, captures, source: this.source, scopes: scopeTable,
      captureNames: captures.map((c) => c.name),
      code: Int32Array.from(code), positions: Int32Array.from(positions),
    };
  }

  private fail(message: string, pos: number): never { throw new MoyuError("語法錯誤", message, pos); }

  /** 名稱類的錯誤不影響後面的分析，編輯器可以一次看到全部 */
  private complain(message: string, pos: number): void {
    if (!this.options.report) this.fail(message, pos);
    this.options.report!.errors.push(new MoyuError("語法錯誤", message, pos));
  }

  // ── 作用域 ────────────────────────────────────────────

  private record(d: Declared, global = false): Decl | null {
    if (!this.options.report || d.name.startsWith(" ")) return null;
    const decl: Decl = { name: d.name, kind: d.kind, pos: d.pos, refs: [], signature: d.signature ?? "", global, alias: d.alias ?? null };
    this.options.report.decls.push(decl);
    return decl;
  }

  private checkDuplicates(names: Name[], existing: Iterable<string>): void {
    const seen = new Set(existing);
    for (const { name, pos } of names) {
      if (seen.has(name)) this.complain(`「${name}」已經宣告過了；要改變它的值，請直接寫「${name} = ……」`, pos);
      seen.add(name);
    }
  }

  private hidden(): void { this.fn.locals.push({ name: "", constant: false, declared: true, decl: null }); }

  /**
   * 編譯一個區塊。變數先全部佔好槽位，內層函式才能提到後面才宣告的函式。
   * given 是已經放在堆疊上的變數（參數、迴圈變數、錯誤變數）。
   */
  private block(body: Stmt[], pos: number, given: Declared[] = [], pop = true, prologue?: () => void): void {
    const f = this.fn;
    const start = f.locals.length;
    for (const d of given) {
      f.locals.push({ name: d.name, constant: d.constant, declared: !prologue, decl: d.name ? this.record(d) : null });
    }
    prologue?.();
    const names = body.flatMap(declares);
    this.checkDuplicates(names, given.map((g) => g.name));
    for (const d of names) f.locals.push({ name: d.name, constant: d.constant, declared: false, decl: this.record(d) });
    if (names.length) this.emit("未設定", pos, names.length);
    f.blocks.push(start);
    for (const s of body) this.statement(s);
    f.blocks.pop();
    const count = f.locals.length - start;
    if (pop && count) this.emit("離開區塊", pos, count);
    f.locals.length = start;
  }

  /** 堆疊頂端的值存進剛宣告的變數 */
  private initialize({ name, pos }: Name): void {
    const f = this.fn;
    if (!f.parent && !f.blocks.length) {
      this.emit("設全域", pos, this.globals.slots.get(name)!.index);
      this.declaredGlobals.add(name);
      return;
    }
    const start = f.blocks.at(-1)!;
    const slot = f.locals.findIndex((l, i) => i >= start && l.name === name);
    this.emit("設區域", pos, slot);
    f.locals[slot]!.declared = true;
  }

  private findLocal(f: FunctionState, name: string, inner: boolean): number {
    for (let i = f.locals.length - 1; i >= 0; i--) {
      const l = f.locals[i]!;
      if (l.name === name && (l.declared || inner)) return i;
    }
    return -1;
  }

  private findCapture(f: FunctionState, name: string): number {
    const add = (local: boolean, index: number, constant: boolean, decl: Decl | null) => {
      const found = f.captures.findIndex((c) => c.local === local && c.index === index);
      return found >= 0 ? found : f.captures.push({ local, index, constant, name, decl }) - 1;
    };
    if (name === "上層" && f.method) return add(false, SUPER, true, null);
    if (!f.parent) return -1;
    const local = this.findLocal(f.parent, name, true);
    if (local >= 0) return add(true, local, f.parent.locals[local]!.constant, f.parent.locals[local]!.decl);
    const outer = this.findCapture(f.parent, name);
    return outer >= 0 ? add(false, outer, f.parent.captures[outer]!.constant, f.parent.captures[outer]!.decl) : -1;
  }

  private find(name: string): Ref | null {
    const f = this.fn;
    const local = this.findLocal(f, name, false);
    if (local >= 0) return { kind: "區域", index: local, constant: f.locals[local]!.constant, decl: f.locals[local]!.decl };
    const capture = this.findCapture(f, name);
    if (capture >= 0) return { kind: "捕獲", index: capture, constant: f.captures[capture]!.constant, decl: f.captures[capture]!.decl };
    const g = this.globals.slots.get(name);
    if (g && (f.parent || this.declaredGlobals.has(name))) return { kind: "全域", ...g };
    const native = this.builtins.get(name);
    return native === undefined ? null : { kind: "內建", value: native };
  }

  private resolve(name: string, pos: number, extra = ""): Ref {
    const found = this.find(name);
    if (found) {
      if (found.kind !== "內建") found.decl?.refs.push(pos);
      return found;
    }
    const f = this.fn;
    if (this.globals.slots.has(name) || f.locals.some((l) => l.name === name)) {
      this.complain(`「${name}」要先宣告才能使用，它的宣告寫在後面`, pos);
    } else {
      const names = new Set([...this.globals.slots.keys(), ...this.builtins.keys()]);
      for (let s: FunctionState | null = f; s; s = s.parent) for (const l of s.locals) if (l.name) names.add(l.name);
      const near = suggest(name, names);
      this.complain(`找不到「${name}」${near ? `，你是不是想寫「${near}」` : ""}${extra}`, pos);
    }
    return { kind: "全域", index: 0, constant: false, decl: null }; // 只有編輯器分析會走到這裡，不會執行
  }

  private load(ref: Ref, pos: number): void {
    if (ref.kind === "內建") this.literal(ref.value, pos);
    else this.emit(`取${ref.kind}`, pos, ref.index);
  }

  // ── 敘述 ──────────────────────────────────────────────

  private statement(s: Stmt): void {
    const f = this.fn;
    // 「當」每一圈都要重新判斷，所以標記放在迴圈開頭
    if (s.type !== "while" && s.type !== "block") this.mark(s.pos);
    switch (s.type) {
      case "expr":
        this.expr(s.expr);
        this.emit("丟棄", s.pos);
        return;
      case "let":
        this.expr(s.value);
        return this.initialize(s.name);
      case "unpack":
        this.expr(s.value);
        if (s.kind === "list") this.emit("拆清單", s.pos, s.names.length, s.rest ? 1 : 0);
        else this.emit("拆字典", s.pos, this.constant(s.names.map((n) => n.key)));
        for (const n of s.names) this.initialize(n);
        if (s.rest) this.initialize(s.rest);
        return;
      case "class":
        if (s.parent) this.expr(s.parent);
        else this.literal(null, s.pos);
        for (const m of s.methods) {
          this.record({ name: m.name, pos: m.pos, constant: true, kind: "方法", signature: signature(m, `${s.name.name}.${m.name}`) });
          this.functionExpr(m, true);
        }
        this.emit("建類別", s.parent?.pos ?? s.pos, this.constant(s.name.name), s.methods.length);
        return this.initialize(s.name);
      case "import":
        this.emit("匯入", s.pos, this.constant(s.path));
        if (s.all) return this.initialize(s.all);
        for (const n of s.names) {
          this.emit("複製", n.pos);
          this.emit("取匯出", n.pos, this.constant(n.name));
          this.initialize(n);
        }
        this.emit("丟棄", s.pos);
        return;
      case "assign": return this.assign(s);
      case "assignList": {
        this.expr(s.value);
        this.emit("拆清單", s.pos, s.targets.length, 0);
        // 值依序在堆疊頂端，一個一個存進去
        for (const t of s.targets) {
          if (t.type === "name") this.store(t);
          else {
            this.expr(t.object);
            if (t.type === "index") { this.expr(t.index); this.emit("存索引", t.pos); }
            else this.emit("存欄位", t.pos, this.constant(t.name));
          }
        }
        return;
      }
      case "block": return this.block(s.body, s.pos);
      case "test":
        this.functionExpr({ type: "function", name: s.name, params: [], body: s.body, pos: s.pos });
        this.emit("登記測試", s.pos);
        return;
      case "if": {
        this.expr(s.test);
        const skip = this.emit("假則跳", s.pos, 0);
        this.block(s.then, s.pos);
        if (s.otherwise) {
          const end = this.emit("跳躍", s.pos, 0);
          this.land(skip);
          this.block(s.otherwise, s.pos);
          this.land(end);
        } else this.land(skip);
        return;
      }
      case "while":
        return this.loop(s.pos, () => {
          this.mark(s.pos);
          this.expr(s.test);
          return this.emit("假則跳", s.pos, 0);
        }, s.body);
      case "repeat":
        this.expr(s.count);
        this.emit("檢查次數", s.count.pos);
        this.hidden();
        this.loop(s.pos, () => this.emit("下一次", s.pos, 0), s.body);
        this.emit("離開區塊", s.pos, 1);
        f.locals.pop();
        return;
      case "for": {
        if (s.names[0]!.name === s.names[1]?.name) this.complain(`迴圈變數「${s.names[0]!.name}」重複了`, s.names[1]!.pos);
        const it = s.iterable;
        if (it.type === "binary" && it.op === "到") {
          this.expr(it.left);
          this.expr(it.right);
          this.emit("走訪範圍", it.pos);
        } else {
          this.expr(it);
          this.emit("走訪", it.pos);
        }
        this.hidden();
        this.loop(s.pos, () => this.emit("下一個", s.pos, s.names.length, 0), s.body,
          s.names.map((n) => ({ ...n, constant: false, kind: "變數" })));
        this.emit("離開區塊", s.pos, 1);
        f.locals.pop();
        return;
      }
      case "return":
        if (!s.value) return this.returnDefault(s.pos);
        this.expr(s.value);
        this.emit("回傳", s.pos);
        return;
      case "break":
      case "continue": {
        const loop = f.loops.at(-1)!;
        for (let i = loop.tries; i < f.tries; i++) this.emit("結束嘗試", s.pos);
        if (f.locals.length > loop.locals) this.emit("離開區塊", s.pos, f.locals.length - loop.locals);
        const jump = this.emit("跳躍", s.pos, loop.start);
        if (s.type === "break") loop.breaks.push(jump);
        return;
      }
      case "throw":
        this.expr(s.value);
        this.emit("拋出", s.pos);
        return;
      case "try": {
        const handler = this.emit("嘗試", s.pos, 0);
        f.tries++;
        this.block(s.body, s.pos);
        f.tries--;
        this.emit("結束嘗試", s.pos);
        const end = this.emit("跳躍", s.pos, 0);
        this.land(handler);
        // VM 會把錯誤的值放上堆疊，不管有沒有取名字
        this.block(s.handler, s.pos, [{ ...(s.name ?? { name: "", pos: s.pos }), constant: false, kind: "變數" }]);
        this.land(end);
        return;
      }
    }
  }

  /** head 產生「結束時跳走」的指令，並回傳要回填的位置 */
  private loop(pos: number, head: () => number, body: Stmt[], given: Declared[] = []): void {
    const f = this.fn;
    const loop: Loop = { start: f.code.length, locals: f.locals.length, tries: f.tries, breaks: [] };
    f.loops.push(loop);
    const exit = head();
    this.block(body, pos, given);
    this.emit("跳躍", pos, loop.start);
    this.land(exit, ...loop.breaks);
    f.loops.pop();
  }

  private writable(t: Extract<Target, { type: "name" }>): Exclude<Ref, { kind: "內建" }> {
    const ref = this.resolve(t.name, t.pos, `；要宣告新變數請寫「令 ${t.name} = ……」`);
    if (ref.kind !== "內建" && !ref.constant) return ref;
    this.complain(`「${t.name}」是固定的，不能改變它的值`, t.pos);
    return { kind: "全域", index: 0, constant: false, decl: null };
  }

  private store(t: Extract<Target, { type: "name" }>, ref = this.writable(t)): void {
    this.emit(ref.kind === "全域" ? "改全域" : `設${ref.kind}`, t.pos, ref.index);
  }

  private assign(s: Extract<Stmt, { type: "assign" }>): void {
    const t = s.target;
    const value = () => {
      this.expr(s.value);
      if (s.op) this.emit(BINARY[s.op]!, s.pos);
    };
    if (t.type === "name") {
      const ref = this.writable(t);
      if (s.op) this.load(ref, t.pos);
      value();
      return this.store(t, ref);
    }
    this.expr(t.object);
    if (t.type === "member") {
      const name = this.constant(t.name);
      if (s.op) { this.emit("複製", t.pos); this.emit("取欄位", t.pos, name); }
      value();
      this.emit("設欄位", t.pos, name);
    } else {
      this.expr(t.index);
      if (s.op) { this.emit("複製二", t.pos); this.emit("取索引", t.pos); }
      value();
      this.emit("設索引", t.pos);
    }
  }

  // ── 運算式：每一個都剛好在堆疊上留下一個值 ────────────

  /** 清單內容或參數；有「...」時分段建立清單再接起來 */
  private listOf(items: Expr[], pos: number): void {
    let parts = 0;
    let run = 0;
    const flush = () => {
      if (run) { this.emit("建清單", pos, run); parts++; }
      run = 0;
    };
    for (const x of items) {
      if (x.type === "spread") {
        flush();
        this.expr(x.value);
        this.emit("檢查展開", x.pos);
        parts++;
      } else { this.expr(x); run++; }
    }
    if (!parts) { this.emit("建清單", pos, run); return; }
    flush();
    this.emit("串接清單", pos, parts);
  }

  private expr(e: Expr): void {
    switch (e.type) {
      case "literal": return this.literal(e.value, e.pos);
      case "name": return this.load(this.resolve(e.name, e.pos), e.pos);
      case "template":
        for (const p of e.parts) typeof p === "string" ? this.literal(p, e.pos) : this.expr(p);
        this.emit("建字串", e.pos, e.parts.length);
        return;
      case "list": return this.listOf(e.items, e.pos);
      case "spread": return this.fail("「...」不能用在這裡", e.pos);
      case "dict":
        for (const { key, value } of e.entries) { this.expr(key); this.expr(value); }
        this.emit("建字典", e.pos, e.entries.length);
        return;
      case "unary":
        // 負數常值直接算好
        if (e.op === "-" && e.operand.type === "literal" && typeof e.operand.value === "number") {
          return this.literal(-e.operand.value, e.pos);
        }
        this.expr(e.operand);
        this.emit(e.op === "-" ? "負" : "非", e.pos);
        return;
      case "binary":
        this.expr(e.left);
        this.expr(e.right);
        this.emit(BINARY[e.op]!, e.pos);
        return;
      case "logical": {
        this.expr(e.left);
        const end = this.emit(LOGICAL[e.op], e.pos, 0);
        this.expr(e.right);
        this.land(end);
        return;
      }
      case "cond": {
        this.expr(e.test);
        const no = this.emit("假則跳", e.pos, 0);
        this.expr(e.then);
        const end = this.emit("跳躍", e.pos, 0);
        this.land(no);
        this.expr(e.otherwise);
        this.land(end);
        return;
      }
      case "index":
        this.expr(e.object);
        this.expr(e.index);
        this.emit("取索引", e.pos);
        return;
      case "member":
        this.expr(e.object);
        this.emit("取欄位", e.pos, this.constant(e.name));
        return;
      case "super":
        this.load(this.resolve("自己", e.pos), e.pos);
        this.load(this.find("上層")!, e.pos);
        this.emit("取上層", e.pos, this.constant(e.name));
        return;
      case "call": {
        const c = e.callee;
        if (e.args.some((a) => a.type === "spread")) {
          this.expr(c);
          this.listOf(e.args, e.pos);
          this.emit("展開", e.pos);
          this.emit("呼叫", e.pos, 0);
          return;
        }
        this.expr(c.type === "member" ? c.object : c);
        for (const a of e.args) this.expr(a);
        if (c.type === "member") this.emit("呼叫方法", c.pos, this.constant(c.name), e.args.length);
        else this.emit("呼叫", e.pos, e.args.length);
        return;
      }
      case "function": return this.functionExpr(e);
      case "match": {
        this.expr(e.subject);
        const ends: number[] = [];
        for (const arm of e.arms) {
          const hits: number[] = [];
          const misses: number[] = [];
          if (arm.guard) {
            this.expr(arm.guard);
            misses.push(this.emit("假則跳", arm.guard.pos, 0));
          }
          arm.patterns?.forEach((p, i) => {
            this.emit("複製", p.pos);
            if (p.type === "binary" && p.op === "到") {
              this.expr(p.left);
              this.expr(p.right);
              this.emit("在範圍", p.pos);
            } else {
              this.expr(p);
              this.emit("等於", p.pos);
            }
            if (i === arm.patterns!.length - 1) misses.push(this.emit("假則跳", p.pos, 0));
            else {
              this.emit("非", p.pos);
              hits.push(this.emit("假則跳", p.pos, 0));
            }
          });
          this.land(...hits);
          this.emit("丟棄", arm.body.pos);
          this.expr(arm.body);
          ends.push(this.emit("跳躍", arm.body.pos, 0));
          this.land(...misses);
        }
        this.emit("無分支", e.pos);
        this.land(...ends);
        return;
      }
    }
  }

  private functionExpr(e: FunctionExpr, method = false): void {
    const f = new FunctionState(e.name, this.fn, method);
    const params: Declared[] = e.params.map((p) => ({ name: p.name, pos: p.pos, constant: false, kind: "參數" }));
    const offset = method ? 1 : 0;
    f.slots = e.params.length + offset;
    f.required = e.params.filter((p) => !p.value && !p.rest).length + offset;
    f.rest = e.params.at(-1)?.rest ?? false;
    this.fn = f;
    if (method) f.locals.push({ name: "自己", constant: true, declared: true, decl: null });
    this.block(e.body, e.pos, params, false, () => {
      // 預設值可以用到前面的參數，但看不到自己和後面的
      e.params.forEach((p, i) => {
        if (p.value) {
          const skip = this.emit("預設", p.pos, i + offset, 0);
          this.expr(p.value);
          this.emit("設區域", p.pos, i + offset);
          this.land(skip);
        }
        f.locals[i + offset]!.declared = true;
      });
    });
    const proto = this.finish(e.pos);
    this.fn = f.parent!;
    this.emit("建函式", e.pos, this.constant(proto));
  }
}
