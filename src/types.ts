import type { Expr, FunctionExpr, Stmt, Target } from "./ast.ts";
import { METHODS, globals } from "./builtins.ts";
import type { Decl } from "./compiler.ts";
import { suggest } from "./errors.ts";
import { Native } from "./values.ts";

/**
 * 不需要標註的型別檢查。原則是寧可漏報也不誤報：只要有一點不確定就當成「任意」。
 * 反覆走訪整個程式，讓每個變數的型別由「還不知道」往「任意」合併，直到不再變化，最後一輪才回報問題。
 */
type Basic = "數字" | "字串" | "布林" | "空" | "清單" | "字典" | "任意";
interface FuncType { k: "函式"; name: string; min: number; max: number; ret: Type }
interface ClassType { k: "類別"; name: string; parent: ClassType | null; open: boolean; methods: Map<string, FuncType>; instance: InstanceType }
interface InstanceType { k: "物件"; cls: ClassType }
/** null 表示還沒推論出來 */
type Type = Basic | FuncType | ClassType | InstanceType | null;

export interface Problem { pos: number; message: string }

const join = (a: Type, b: Type): Type => (a === b || b === null ? a : a === null ? b : "任意");
const label = (t: Type): string => (typeof t === "string" ? t : t === null ? "任意" : t.k === "物件" ? t.cls.name : t.k);
const known = (t: Type): boolean => t !== null && t !== "任意";
const not = (t: Type, ...allowed: Type[]): boolean => known(t) && !allowed.includes(t);

const group = <T extends string>(rows: Record<string, string>): Record<string, T> =>
  Object.fromEntries(Object.entries(rows).flatMap(([type, names]) => names.split(" ").map((n) => [n, type as T])));

const METHOD_RETURNS: Record<string, Record<string, Basic>> = {
  字串: group({ 數字: "長度", 清單: "分割 分行", 布林: "包含 開頭是 結尾是", 字串: "取代 修剪 大寫 小寫 反轉 切片 重複 靠右 靠左" }),
  清單: group({
    數字: "長度 總和", 布林: "包含 全部 任一", 字串: "連接", 字典: "分組", 空: "每個",
    清單: "加入 切片 反轉 轉換 篩選 排序 插入 去重 攤平 配對 分塊 洗牌",
  }),
};
const MATH = "絕對值 平方根 無條件捨去 無條件進位 四捨五入 正弦 餘弦 正切 對數";
const BUILTIN_RETURNS: Record<string, Basic> = group({
  數字: `長度 時間 隨機 ${MATH}`, 字串: "型別 字串 中文數字 轉JSON 讀檔", 布林: "是一種 檔案存在", 字典: "現在", 空: "印出 寫檔 斷言 斷言相等",
});
const NUMERIC = new Set(`${MATH} 中文數字`.split(" "));

const BUILTINS = new Map<string, Type>([...globals({ print() {} })].map(([name, v]) => [
  name,
  v instanceof Native ? { k: "函式", name, min: v.min, max: v.max, ret: BUILTIN_RETURNS[name] ?? "任意" } : typeof v === "number" ? "數字" : "任意",
]));

interface Context { ret: Type; self: InstanceType | null }

class Checker {
  private decls = new Map<number, Decl>();
  private types = new Map<Decl, Type>();
  private functions = new Map<FunctionExpr, FuncType>();
  private classes = new Map<Stmt, ClassType>();
  /** 檔案裡曾經被設定過的欄位；物件可以隨時加欄位，所以只看名字 */
  private fields = new Set<string>();
  private imports: boolean;
  private context: Context = { ret: null, self: null };
  private changed = false;
  private quiet = 0;
  private problems = new Map<number, string>();
  private body: Stmt[];

  constructor(body: Stmt[], decls: Decl[]) {
    this.body = body;
    this.imports = body.some((s) => s.type === "import");
    for (const d of decls) for (const p of [d.pos, ...d.refs]) this.decls.set(p, d);
  }

  run(): Problem[] {
    for (let round = 0; round < 50; round++) {
      this.changed = false;
      this.problems.clear();
      this.block(this.body);
      if (!this.changed) return [...this.problems].map(([pos, message]) => ({ pos, message })).sort((a, b) => a.pos - b.pos);
    }
    return []; // 沒有收斂就不下結論
  }

  private report(pos: number, message: string): "任意" {
    if (!this.quiet && !this.problems.has(pos)) this.problems.set(pos, message);
    return "任意";
  }

  private flow(pos: number, t: Type): void {
    const d = this.decls.get(pos);
    if (!d) return;
    const old = this.types.get(d) ?? null;
    const now = join(old, t);
    if (now === old) return;
    this.types.set(d, now);
    this.changed = true;
  }

  // ── 敘述 ──────────────────────────────────────────────

  private block(body: Stmt[]): void { for (const s of body) this.statement(s); }

  private statement(s: Stmt): void {
    switch (s.type) {
      case "let": return this.flow(s.name.pos, this.expr(s.value));
      case "unpack": {
        const t = this.expr(s.value);
        const ok = s.kind === "list" ? !not(t, "清單") : t === "字典" || !known(t) || (typeof t === "object" && t?.k === "物件");
        if (!ok) this.report(s.pos, s.kind === "list" ? `只有清單能拆成 [ ]，但這裡是${label(t)}` : `只有字典和物件能拆成 { }，但這裡是${label(t)}`);
        for (const n of s.names) this.flow(n.pos, "任意");
        if (s.rest) this.flow(s.rest.pos, "清單");
        return;
      }
      case "class": return this.classStatement(s);
      case "import":
        for (const n of s.all ? [s.all] : s.names) this.flow(n.pos, "任意");
        return;
      case "assign": return this.assign(s);
      case "assignList": {
        const t = this.expr(s.value);
        if (not(t, "清單")) this.report(s.pos, `只有清單能拆成 [ ]，但這裡是${label(t)}`);
        for (const x of s.targets) this.store(x, "任意");
        return;
      }
      case "expr": this.expr(s.expr); return;
      case "block": return this.block(s.body);
      case "test": return this.block(s.body);
      case "if":
        this.expr(s.test);
        this.block(s.then);
        if (s.otherwise) this.block(s.otherwise);
        return;
      case "while": this.expr(s.test); return this.block(s.body);
      case "repeat": {
        const n = this.expr(s.count);
        if (not(n, "數字")) this.report(s.count.pos, `重複的次數必須是數字，但這裡是${label(n)}`);
        return this.block(s.body);
      }
      case "for": {
        const range = s.iterable.type === "binary" && s.iterable.op === "到";
        const t = this.expr(s.iterable);
        if (not(t, "清單", "字串", "字典")) this.report(s.iterable.pos, `「對於」只能走訪清單、字串或字典，但這裡是${label(t)}`);
        const value: Type = t === null ? null : range ? "數字" : t === "字串" ? "字串" : "任意";
        const key: Type = t === null ? null : t === "清單" || t === "字串" ? "數字" : "任意";
        if (s.names.length === 2) { this.flow(s.names[0]!.pos, key); this.flow(s.names[1]!.pos, value); }
        else this.flow(s.names[0]!.pos, value);
        return this.block(s.body);
      }
      case "return":
        this.context.ret = join(this.context.ret, s.value ? this.expr(s.value) : "空");
        return;
      case "throw": this.expr(s.value); return;
      case "try":
        // 「嘗試」裡的錯誤常常是故意的
        this.quiet++;
        this.block(s.body);
        this.quiet--;
        if (s.name) this.flow(s.name.pos, "任意");
        return this.block(s.handler);
    }
  }

  private classStatement(s: Extract<Stmt, { type: "class" }>): void {
    let c = this.classes.get(s);
    if (!c) {
      c = { k: "類別", name: s.name.name, parent: null, open: false, methods: new Map(), instance: null! };
      c.instance = { k: "物件", cls: c };
      this.classes.set(s, c);
      this.changed = true;
    }
    if (s.parent) {
      const p = this.expr(s.parent);
      if (typeof p === "object" && p?.k === "類別") c.parent = p;
      else if (p !== null && !c.open) {
        c.open = true;
        this.changed = true;
        if (known(p)) this.report(s.parent.pos, `「繼承」後面必須是類別，但這裡是${label(p)}`);
      }
    }
    const saved = this.context;
    this.context = { ret: null, self: c.instance };
    for (const m of s.methods) c.methods.set(m.name, this.functionType(m));
    this.context = saved;
    this.flow(s.name.pos, c);
  }

  private assign(s: Extract<Stmt, { type: "assign" }>): void {
    const old = s.op ? this.expr(s.target) : null;
    const value = this.expr(s.value);
    this.store(s.target, s.op ? this.binary(s.op, old, value, s.pos) : value);
  }

  private store(t: Target, value: Type): void {
    if (t.type === "name") return this.flow(t.pos, value);
    const object = this.expr(t.object);
    if (t.type === "member") {
      if (!this.fields.has(t.name)) { this.fields.add(t.name); this.changed = true; }
      if (known(object) && object !== "字典" && (typeof object === "string" || object?.k !== "物件")) {
        this.report(t.pos, `只有字典和物件能設定欄位，但這裡是${label(object)}`);
      }
      return;
    }
    this.expr(t.index);
    if (not(object, "清單", "字典")) this.report(t.pos, `${label(object)}的內容不能修改`);
  }

  // ── 運算式 ────────────────────────────────────────────

  private functionType(f: FunctionExpr): FuncType {
    let t = this.functions.get(f);
    if (!t) {
      const rest = f.params.at(-1)?.rest;
      t = { k: "函式", name: f.name, min: f.params.filter((p) => !p.value && !p.rest).length, max: rest ? Infinity : f.params.length, ret: null };
      this.functions.set(f, t);
      this.changed = true;
    }
    const saved = this.context;
    this.context = { ret: null, self: saved.self };
    for (const p of f.params) {
      if (p.value) this.expr(p.value);
      this.flow(p.pos, p.rest ? "清單" : "任意");
    }
    this.block(f.body);
    const ret = join(this.context.ret, finishes(f.body) ? null : "空");
    this.context = saved;
    const now = join(t.ret, ret);
    if (now !== t.ret) { t.ret = now; this.changed = true; }
    return t;
  }

  private expr(e: Expr): Type {
    switch (e.type) {
      case "literal": return e.value === null ? "空" : typeof e.value === "number" ? "數字" : typeof e.value === "string" ? "字串" : "布林";
      case "template": for (const p of e.parts) if (typeof p !== "string") this.expr(p); return "字串";
      case "name": {
        const d = this.decls.get(e.pos);
        if (d) return this.types.get(d) ?? null;
        // 「自己」可能是子類別的物件，不能只看目前的類別
        return e.name === "自己" ? "任意" : BUILTINS.get(e.name) ?? "任意";
      }
      case "list": for (const x of e.items) this.expr(x); return "清單";
      case "spread": {
        const t = this.expr(e.value);
        if (not(t, "清單")) this.report(e.pos, `「...」只能展開清單，但這裡是${label(t)}`);
        return "任意";
      }
      case "dict": for (const { key, value } of e.entries) { this.expr(key); this.expr(value); } return "字典";
      case "function": return this.functionType(e);
      case "unary": {
        const t = this.expr(e.operand);
        if (e.op === "!") return "布林";
        if (not(t, "數字")) return this.report(e.pos, `只有數字能加負號，但這裡是${label(t)}`);
        return "數字";
      }
      case "logical": return join(this.expr(e.left), this.expr(e.right));
      case "cond": this.expr(e.test); return join(this.expr(e.then), this.expr(e.otherwise));
      case "binary": {
        const a = this.expr(e.left), b = this.expr(e.right);
        if ((e.op === "/" || e.op === "%") && e.right.type === "literal" && e.right.value === 0) return this.report(e.pos, "不能除以零");
        return this.binary(e.op, a, b, e.pos);
      }
      case "index": {
        const o = this.expr(e.object), i = this.expr(e.index);
        if (not(o, "清單", "字串", "字典")) return this.report(e.pos, `${label(o)}不能用索引取值`);
        if ((o === "清單" || o === "字串") && not(i, "數字", "清單")) return this.report(e.pos, `索引必須是整數，但這裡是${label(i)}`);
        return o === "字串" ? "字串" : o === null ? null : "任意";
      }
      case "member": return this.member(this.expr(e.object), e.name, e.pos);
      case "super": return "任意";
      case "call": {
        const f = this.expr(e.callee);
        const args = e.args.map((a) => this.expr(a));
        return this.call(f, args, e.args.some((a) => a.type === "spread"), e);
      }
      case "match": {
        this.expr(e.subject);
        let t: Type = null;
        for (const arm of e.arms) {
          for (const p of arm.patterns ?? []) this.expr(p);
          if (arm.guard) this.expr(arm.guard);
          t = join(t, this.expr(arm.body));
        }
        return t;
      }
    }
  }

  private binary(op: string, a: Type, b: Type, pos: number): Type {
    const wrong = (what = "運算") => this.report(pos, `${label(a)}和${label(b)}不能用「${op}」${what}`);
    switch (op) {
      case "==": case "!=": return "布林";
      case "在": return not(b, "清單", "字典", "字串") || (b === "字串" && not(a, "字串")) ? this.report(pos, `不能用「在」檢查${label(b)}裡有沒有${label(a)}`) : "布林";
      case "<": case "<=": case ">": case ">=": {
        const bad = not(a, "數字", "字串") || not(b, "數字", "字串") || (known(a) && known(b) && a !== b);
        if (bad) wrong("比較大小");
        return "布林";
      }
      case "+":
        if (a === "字串" || b === "字串") return "字串";
        if (a === null || b === null) return null;
        if (!known(a) || !known(b)) return "任意";
        return a === b && (a === "數字" || a === "清單") ? a : wrong();
      default:
        if (not(a, "數字") || not(b, "數字")) return wrong();
        return op === "到" ? "清單" : "數字";
    }
  }

  private member(o: Type, name: string, pos: number): Type {
    if (o === null) return null;
    if (o === "任意" || o === "字典") return "任意";
    const missing = (names: Iterable<string>) => {
      const near = suggest(name, names);
      return this.report(pos, `${label(o)}沒有「${name}」${near ? `，你是不是想寫「${near}」` : ""}`);
    };
    if (typeof o === "string") {
      const methods = METHODS[o] ?? {};
      if (!Object.hasOwn(methods, name)) return missing(Object.keys(methods));
      const m = methods[name]!;
      return { k: "函式", name, min: m.min, max: m.max, ret: METHOD_RETURNS[o]?.[name] ?? "任意" };
    }
    if (o.k !== "物件") return missing([]);
    const names: string[] = [];
    // 欄位會蓋過同名的方法
    if (this.fields.has(name)) return "任意";
    for (let c: ClassType | null = o.cls; c; c = c.parent) {
      const m = c.methods.get(name);
      if (m) return m;
      if (c.open) return "任意";
      names.push(...c.methods.keys());
    }
    // 其他檔案的函式也可能替物件加上欄位
    return this.imports ? "任意" : missing([...names, ...this.fields]);
  }

  private call(f: Type, args: Type[], spread: boolean, e: Extract<Expr, { type: "call" }>): Type {
    if (f === null) return null;
    if (f === "任意") return "任意";
    const pos = e.callee.type === "member" ? e.callee.pos : e.pos;
    if (typeof f === "string" || f.k === "物件") return this.report(pos, `${label(f)}不是函式，不能呼叫`);
    const count = (name: string, min: number, max: number) => {
      if (spread || (args.length >= min && args.length <= max)) return;
      const want = min === max ? `${min}` : max === Infinity ? `至少 ${min}` : `${min} 到 ${max}`;
      this.report(pos, `「${name}」需要 ${want} 個參數，但給了 ${args.length} 個`);
    };
    if (f.k === "類別") {
      let c: ClassType | null = f;
      while (c && !c.methods.has("建立")) {
        if (c.open) return f.instance;
        c = c.parent;
      }
      const make = c?.methods.get("建立");
      count(f.name, make?.min ?? 0, make?.max ?? 0);
      return f.instance;
    }
    count(f.name, f.min, f.max);
    if (e.callee.type === "name" && BUILTINS.get(e.callee.name) === f && NUMERIC.has(f.name) && args[0] !== undefined && not(args[0], "數字")) {
      this.report(e.args[0]!.pos, `「${f.name}」需要數字，但這裡是${label(args[0])}`);
    }
    return f.ret;
  }
}

/** 區塊一定會以「回傳」或「拋出」結束；不確定時回傳 false */
function finishes(body: Stmt[]): boolean {
  const last = body.at(-1);
  if (!last) return false;
  switch (last.type) {
    case "return": case "throw": return true;
    case "block": return finishes(last.body);
    case "if": return !!last.otherwise && finishes(last.then) && finishes(last.otherwise);
    case "try": return finishes(last.body) && finishes(last.handler);
    default: return false;
  }
}

/** decls 來自編譯器的分析結果；程式必須沒有語法與名稱錯誤 */
export const checkTypes = (body: Stmt[], decls: Decl[]): Problem[] => new Checker(body, decls).run();
