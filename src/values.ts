import type { Source } from "./errors.ts";

export type Dict = Map<string, Value>;
export type Value = number | string | boolean | null | Value[] | Dict | Func | Native | Class | Instance | Bound;

/** 編譯好的函式本體 */
export interface Proto {
  name: string;
  /** 至少要給幾個參數；slots 是參數佔的槽位數（方法的「自己」也算在內） */
  required: number;
  slots: number;
  /** 最後一個參數收集剩下的所有值 */
  rest: boolean;
  method: boolean;
  source: Source;
  /** 除錯用：每個敘述執行時看得到的區域變數 */
  scopes: { name: string; slot: number }[][];
  captureNames: string[];
  code: Int32Array;
  constants: (Value | Proto)[];
  /** 每個 code 位置對應的原始碼位移 */
  positions: Int32Array;
  /** 要捕獲的變數：來自外層函式的區域變數，或外層自己捕獲的變數 */
  captures: { local: boolean; index: number }[];
}

/** 被閉包捕獲的變數。外層區塊還在時指向堆疊，離開後才把值搬進來 */
export class Cell {
  open = true;
  slot: number;
  value: Value | undefined = undefined;
  constructor(slot: number) {
    this.slot = slot;
  }
}

export class Func {
  proto: Proto;
  cells: Cell[];
  constructor(proto: Proto, cells: Cell[]) {
    this.proto = proto;
    this.cells = cells;
  }
  get name(): string { return this.proto.name; }
}

export class Class {
  name: string;
  parent: Class | null;
  methods: Map<string, Func>;
  constructor(name: string, parent: Class | null, methods: Map<string, Func>) {
    this.name = name;
    this.parent = parent;
    this.methods = methods;
  }
  find(name: string): Func | undefined {
    for (let c: Class | null = this; c; c = c.parent) {
      const m = c.methods.get(name);
      if (m) return m;
    }
    return undefined;
  }
  *names(): Generator<string> {
    for (let c: Class | null = this; c; c = c.parent) yield* c.methods.keys();
  }
}

export class Instance {
  cls: Class;
  fields: Dict = new Map();
  constructor(cls: Class) {
    this.cls = cls;
  }
}

/** 已經綁定物件的方法，例如把「狗.叫」存到變數裡 */
export class Bound {
  self: Instance;
  fn: Func;
  constructor(self: Instance, fn: Func) {
    this.self = self;
    this.fn = fn;
  }
  get name(): string { return this.fn.name; }
}

export type Call = (fn: Value, args: Value[]) => Value;

export class Native {
  name: string;
  min: number;
  max: number;
  run: (args: Value[], call: Call) => Value;
  constructor(name: string, min: number, max: number, run: (args: Value[], call: Call) => Value) {
    this.name = name;
    this.min = min;
    this.max = max;
    this.run = run;
  }
}

export function typeName(v: Value): string {
  if (v === null) return "空";
  if (typeof v === "number") return "數字";
  if (typeof v === "string") return "字串";
  if (typeof v === "boolean") return "布林";
  if (Array.isArray(v)) return "清單";
  if (v instanceof Map) return "字典";
  if (v instanceof Instance) return v.cls.name;
  if (v instanceof Class) return "類別";
  return "函式";
}

/** 只有「假」和「空」算假，0 和空字串都算真 */
export const truthy = (v: Value): boolean => v !== false && v !== null;

export function show(v: Value, nested = false, seen: Value[] = []): string {
  if (v === null) return "空";
  if (typeof v === "boolean") return v ? "真" : "假";
  if (typeof v === "string") return nested ? `「${v}」` : v;
  if (typeof v === "number") return String(v);
  if (v instanceof Func || v instanceof Native || v instanceof Bound) return `<函式 ${v.name}>`;
  if (v instanceof Class) return `<類別 ${v.name}>`;
  if (seen.includes(v)) return "……";
  const inner = [...seen, v];
  if (Array.isArray(v)) return `[${v.map((x) => show(x, true, inner)).join(", ")}]`;
  const dict = v instanceof Instance ? v.fields : v;
  return `${v instanceof Instance ? v.cls.name + " " : ""}{${[...dict].map(([k, x]) => `${k}: ${show(x, true, inner)}`).join(", ")}}`;
}

export function equal(a: Value, b: Value): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => equal(x, b[i]!));
  if (a instanceof Map && b instanceof Map) {
    return a.size === b.size && [...a].every(([k, x]) => b.has(k) && equal(x, b.get(k)!));
  }
  return false;
}
