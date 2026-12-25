import { METHODS, NativeError, toKey } from "./builtins.ts";
import { suggest } from "./errors.ts";
import { Bound, Instance, Native, equal, show, typeName, type Dict, type Func, type Proto, type Value } from "./values.ts";

/** VM 的慢速路徑：型別檢查、錯誤訊息，以及不常用的運算。錯誤位置由 VM 補上。 */
const bad = (message: string): never => { throw new NativeError(message); };

const hint = (name: string, from: Iterable<string>): string => {
  const near = suggest(name, from);
  return near ? `，你是不是想寫「${near}」` : "";
};

export function arithmetic(op: string, a: Value, b: Value): Value {
  if (op === "+") {
    if (typeof a === "string" || typeof b === "string") return show(a) + show(b);
    if (Array.isArray(a) && Array.isArray(b)) return [...a, ...b];
  }
  if (typeof a !== "number" || typeof b !== "number") return bad(`${typeName(a)}和${typeName(b)}不能用「${op}」運算`);
  if ((op === "/" || op === "%") && b === 0) bad("不能除以零");
  let r: number;
  switch (op) {
    case "+": r = a + b; break;
    case "-": r = a - b; break;
    case "*": r = a * b; break;
    case "/": r = a / b; break;
    // 餘數的正負號跟著除數：(-1) % 5 是 4
    case "%": r = a % b; if (r !== 0 && r < 0 !== b < 0) r += b; break;
    default: r = a ** b;
  }
  if (Number.isNaN(r)) bad("這個運算沒有實數結果");
  return Number.isFinite(r) ? r : bad("計算結果超出數字範圍");
}

/** 回傳負數、零或正數 */
export function order(op: string, a: Value, b: Value): number {
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "string" && typeof b === "string") return a < b ? -1 : a > b ? 1 : 0;
  return bad(`${typeName(a)}和${typeName(b)}不能用「${op}」比較大小`);
}

/** 檢查索引並換算負數索引（-1 是最後一個） */
export function position(length: number, index: Value): number {
  if (typeof index !== "number" || !Number.isInteger(index)) return bad(`索引必須是整數，但拿到的是 ${show(index, true)}`);
  const i = index < 0 ? index + length : index;
  return i >= 0 && i < length ? i : bad(`索引 ${index} 超出範圍，長度只有 ${length}（從 0 開始算）`);
}

export function getIndex(object: Value, index: Value): Value {
  // 用清單當索引會取出好幾個，所以「甲[1 到 3]」就是取一段
  if (Array.isArray(index) && (Array.isArray(object) || typeof object === "string")) {
    const from: Value[] = typeof object === "string" ? [...object] : object;
    const picked = index.map((i) => from[position(from.length, i)]!);
    return typeof object === "string" ? picked.join("") : picked;
  }
  if (Array.isArray(object)) return object[position(object.length, index)]!;
  if (typeof object === "string") {
    const chars = [...object];
    return chars[position(chars.length, index)]!;
  }
  if (object instanceof Map) {
    const key = toKey(index);
    const v = object.get(key);
    return v !== undefined ? v : bad(`字典裡沒有「${key}」${hint(key, object.keys())}`);
  }
  return bad(`${typeName(object)}不能用索引取值`);
}

export function setIndex(object: Value, index: Value, value: Value): void {
  if (Array.isArray(object)) object[position(object.length, index)] = value;
  else if (object instanceof Map) object.set(toKey(index), value);
  else bad(`${typeName(object)}的內容不能修改`);
}

export function setMember(object: Value, name: string, value: Value): void {
  if (object instanceof Instance) return void object.fields.set(name, value);
  if (!(object instanceof Map)) return bad(`只有字典和物件能設定欄位，但拿到的是${typeName(object)}`);
  object.set(name, value);
}

export function findMethod(object: Value, name: string): { min: number; max: number; run: Native["run"] } {
  const type = typeName(object);
  if (object instanceof Instance) return bad(`${type}沒有「${name}」${hint(name, [...object.fields.keys(), ...object.cls.names()])}`);
  const methods = METHODS[type] ?? {};
  if (Object.hasOwn(methods, name)) return methods[name]!;
  const names = [...Object.keys(methods), ...(object instanceof Map ? object.keys() : [])];
  return bad(`${type}沒有「${name}」${hint(name, names)}`);
}

/** 字典欄位優先，其次才是該型別的方法 */
export function getMember(object: Value, name: string): Value {
  if (object instanceof Map) {
    const v = object.get(name);
    if (v !== undefined) return v;
  }
  if (object instanceof Instance) {
    const v = object.fields.get(name);
    if (v !== undefined) return v;
    const fn = object.cls.find(name);
    if (fn) return new Bound(object, fn);
  }
  const m = findMethod(object, name);
  return new Native(name, m.min, m.max, (args, call) => m.run([object, ...args], call));
}

export function checkArgs(name: string, min: number, max: number, given: number): void {
  if (given >= min && given <= max) return;
  const want = min === max ? `${min}` : max === Infinity ? `至少 ${min}` : `${min} 到 ${max}`;
  bad(`「${name}」需要 ${want} 個參數，但給了 ${given} 個`);
}

/** 參數個數和宣告不同時：檢查數量、補上未給的、收集剩餘參數。回傳前堆疊會剛好有 slots 個參數 */
export function arrange(p: Proto, stack: any[], base: number, argc: number): void {
  const hidden = p.method ? 1 : 0;
  checkArgs(p.name, p.required - hidden, p.rest ? Infinity : p.slots - hidden, argc - hidden);
  const fixed = p.rest ? p.slots - 1 : p.slots;
  const extra = p.rest ? stack.slice(base + fixed, base + Math.max(argc, fixed)) : null;
  for (let i = argc; i < fixed; i++) stack[base + i] = undefined;
  if (extra) stack[base + fixed] = extra;
}

export function contains(item: Value, box: Value): boolean {
  if (Array.isArray(box)) return box.some((x) => equal(x, item));
  if (box instanceof Map) return box.has(toKey(item));
  if (typeof box === "string" && typeof item === "string") return box.includes(item);
  return bad(`不能用「在」檢查${typeName(box)}裡有沒有${typeName(item)}`);
}

/** 回傳的順序是反的：第一個值會在堆疊頂端 */
export function unpackList(v: Value, count: number, rest: boolean): Value[] {
  if (!Array.isArray(v)) return bad(`只有清單能拆成 [ ]，但拿到的是${typeName(v)}`);
  if (rest ? v.length < count : v.length !== count) {
    bad(`清單有 ${v.length} 個值，但左邊需要${rest ? "至少" : ""} ${count} 個`);
  }
  return [...(rest ? [v.slice(count)] : []), ...v.slice(0, count).reverse()];
}

export function unpackDict(v: Value, keys: string[]): Value[] {
  const fields = v instanceof Map ? v : v instanceof Instance ? v.fields : bad(`只有字典和物件能拆成 { }，但拿到的是${typeName(v)}`);
  return keys.map((k) => fields.get(k) ?? missing(fields, k)).reverse();
}

function missing(d: Dict, key: string): Value {
  return d.has(key) ? null : bad(`字典裡沒有「${key}」${hint(key, d.keys())}`);
}

export function getExport(module: Dict, name: string): Value {
  const v = module.get(name);
  return v !== undefined ? v : bad(`模組裡沒有「${name}」${hint(name, module.keys())}`);
}

export function superMethod(self: Instance, parent: { find(name: string): Func | undefined; name: string }, name: string): Bound {
  const fn = parent.find(name);
  return fn ? new Bound(self, fn) : bad(`上層類別「${parent.name}」沒有「${name}」方法`);
}

/** 「對於」迴圈的走訪狀態，只存在 VM 堆疊上 */
export class Iter {
  i: number;
  start: number;
  end: number;
  /** null 代表數字範圍，直接用 i 當值，不必先建立清單 */
  items: Value[] | null;
  keys: string[] | null;
  constructor(items: Value[] | null, keys: string[] | null, start: number, end: number) {
    this.items = items;
    this.keys = keys;
    this.i = this.start = start;
    this.end = end;
  }
}

export function iterate(source: Value): Iter {
  // 走訪途中加入的元素不會被走到，避免不小心寫出無窮迴圈
  if (Array.isArray(source)) return new Iter(source, null, 0, source.length);
  if (typeof source === "string") {
    const chars = [...source];
    return new Iter(chars, null, 0, chars.length);
  }
  if (source instanceof Map) return new Iter([...source.values()], [...source.keys()], 0, source.size);
  return bad(`「對於」只能走訪清單、字串或字典，但拿到的是${typeName(source)}`);
}
