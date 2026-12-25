import { turtle, type Shape } from "./turtle.ts";
import { Bound, Class, Instance, Native, equal, show, truthy, typeName, type Call, type Dict, type Value } from "./values.ts";

/** 內建函式丟出的錯誤；直譯器會補上位置 */
export class NativeError extends Error {}

export interface Host {
  print(text: string): void;
  input?(prompt: string): string | null;
  /** 找到並讀取模組；name 必須能唯一識別這個檔案。找不到時丟出 NativeError */
  load?(path: string, from: string): { name: string; text: string };
  /** 「畫筆」每畫一筆就呼叫一次 */
  draw?(shape: Shape): void;
  files?: { read(path: string): string; write(path: string, text: string): void; exists(path: string): boolean };
}

/** 不固定的來源集中在這裡，網頁版重播程式時會換成先前記錄的值 */
export const chance = { random: () => Math.random(), now: () => Date.now() };

/** 轉成要顯示的文字；物件若有「轉字串」方法就用它 */
export function text(v: Value, call: Call): string {
  const custom = v instanceof Instance ? v.cls.find("轉字串") : undefined;
  return show(custom ? call(new Bound(v as Instance, custom), []) : v);
}

const bad = (message: string): never => { throw new NativeError(message); };

const num = (v: Value | undefined, what: string): number =>
  typeof v === "number" ? v : bad(`${what}必須是數字，但拿到的是${typeName(v ?? null)}`);
const int = (v: Value | undefined, what: string): number => {
  const n = num(v, what);
  return Number.isInteger(n) ? n : bad(`${what}必須是整數，但拿到的是 ${n}`);
};
const str = (v: Value | undefined, what: string): string =>
  typeof v === "string" ? v : bad(`${what}必須是字串，但拿到的是${typeName(v ?? null)}`);

const finite = (n: number): number => (Number.isFinite(n) ? n : bad("計算結果超出數字範圍"));

export function toKey(v: Value): string {
  if (typeof v === "string") return v;
  if (typeof v === "number") return String(v);
  return bad(`字典的鍵必須是字串或數字，但拿到的是${typeName(v)}`);
}

const MAX_RANGE = 10_000_000;
export function range(a: Value, b: Value): number[] {
  const from = int(a, "「到」的起點");
  const to = int(b, "「到」的終點");
  if (to - from >= MAX_RANGE) bad("範圍太大了，最多一千萬個數字");
  return Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => from + i);
}

function compare(a: Value, b: Value): number {
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "string" && typeof b === "string") return a < b ? -1 : a > b ? 1 : 0;
  return bad(`無法比較${typeName(a)}和${typeName(b)}的大小`);
}

const DIGITS = "零一二三四五六七八九";
/** 把整數寫成中文數字，例如 10203 → 一萬零二百零三 */
export function chineseNumber(n: number): string {
  if (!Number.isSafeInteger(n)) bad("中文數字只支援安全範圍內的整數");
  if (n < 0) return "負" + chineseNumber(-n);
  if (n === 0) return "零";
  const section = (v: number): string => {
    let out = "";
    let gap = false;
    for (const [unit, name] of [[1000, "千"], [100, "百"], [10, "十"], [1, ""]] as const) {
      const d = Math.floor(v / unit) % 10;
      if (d) {
        out += (gap && out ? "零" : "") + DIGITS[d] + name;
        gap = false;
      } else gap = true;
    }
    return out;
  };
  let out = "";
  let gap = false;
  for (const [unit, name] of [[1e12, "兆"], [1e8, "億"], [1e4, "萬"], [1, ""]] as const) {
    // 安全整數最大約九千兆，每一節都不會超過四位
    const v = Math.floor(n / unit) % 10000;
    if (!v) { gap = true; continue; }
    if (out && (gap || v < 1000)) out += "零";
    out += section(v) + name;
    gap = false;
  }
  return out.replace(/^一十/, "十");
}

const chars = (s: Value | undefined): string[] => [...(s as string)];

function pad(s: Value | undefined, width: Value | undefined, fill: Value | undefined, left: boolean): string {
  const text = s as string;
  const f = fill === undefined ? " " : str(fill, "填補的字");
  if ([...f].length !== 1) bad("填補的字必須剛好一個字");
  const need = int(width, "寬度") - chars(text).length;
  if (need > 1_000_000) bad("寬度太大了");
  const more = f.repeat(Math.max(0, need));
  return left ? more + text : text + more;
}

/** 插入或移除的位置；負數從後面算 */
function at(length: number, index: Value | undefined, limit: number): number {
  const i = int(index, "位置");
  const real = i < 0 ? i + length : i;
  return real >= 0 && real < limit ? real : bad(`位置 ${i} 超出範圍，長度只有 ${length}`);
}

function toJson(v: Value): unknown {
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map(toJson);
  const fields = v instanceof Map ? v : v instanceof Instance ? v.fields : bad(`${typeName(v)}不能轉成 JSON`);
  return Object.fromEntries([...fields].map(([k, x]) => [k, toJson(x)]));
}

function fromJson(v: unknown): Value {
  if (Array.isArray(v)) return v.map(fromJson);
  if (typeof v === "object" && v !== null) return new Map(Object.entries(v).map(([k, x]) => [k, fromJson(x)]));
  return v as Value;
}

type Method = { min: number; max: number; run: Native["run"] };
const method = (min: number, max: number, run: Native["run"]): Method => ({ min, max, run });

/** 各型別的方法；args[0] 是方法所屬的值 */
export const METHODS: Record<string, Record<string, Method>> = {
  字串: {
    長度: method(0, 0, ([s]) => [...(s as string)].length),
    分割: method(1, 1, ([s, sep]) => (sep === "" ? [...(s as string)] : (s as string).split(str(sep, "分隔符號")))),
    包含: method(1, 1, ([s, x]) => (s as string).includes(str(x, "要找的內容"))),
    取代: method(2, 2, ([s, a, b]) => (s as string).split(str(a, "要取代的內容")).join(str(b, "新內容"))),
    修剪: method(0, 0, ([s]) => (s as string).trim()),
    大寫: method(0, 0, ([s]) => (s as string).toUpperCase()),
    小寫: method(0, 0, ([s]) => (s as string).toLowerCase()),
    反轉: method(0, 0, ([s]) => [...(s as string)].reverse().join("")),
    開頭是: method(1, 1, ([s, x]) => (s as string).startsWith(str(x, "開頭"))),
    結尾是: method(1, 1, ([s, x]) => (s as string).endsWith(str(x, "結尾"))),
    切片: method(1, 2, ([s, a, b]) => [...(s as string)].slice(int(a, "起點"), b === undefined ? undefined : int(b, "終點")).join("")),
    重複: method(1, 1, ([s, n]) => {
      const times = int(n, "次數");
      if (times < 0) bad("次數不能是負數");
      return (s as string).repeat(times);
    }),
    靠右: method(1, 2, ([s, w, f]) => pad(s, w, f, true)),
    靠左: method(1, 2, ([s, w, f]) => pad(s, w, f, false)),
    位置: method(1, 1, ([s, x]) => {
      const i = (s as string).indexOf(str(x, "要找的內容"));
      return i < 0 ? null : chars((s as string).slice(0, i)).length;
    }),
    分行: method(0, 0, ([s]) => (s as string).split(/\r?\n/)),
  },
  清單: {
    長度: method(0, 0, ([l]) => (l as Value[]).length),
    加入: method(1, 1, ([l, x]) => { (l as Value[]).push(x!); return l!; }),
    取出: method(0, 0, ([l]) => ((l as Value[]).length ? (l as Value[]).pop()! : bad("清單是空的，沒有東西可以取出"))),
    包含: method(1, 1, ([l, x]) => (l as Value[]).some((y) => equal(x!, y))),
    位置: method(1, 1, ([l, x]) => {
      const i = (l as Value[]).findIndex((y) => equal(x!, y));
      return i < 0 ? null : i;
    }),
    切片: method(1, 2, ([l, a, b]) => (l as Value[]).slice(int(a, "起點"), b === undefined ? undefined : int(b, "終點"))),
    反轉: method(0, 0, ([l]) => [...(l as Value[])].reverse()),
    連接: method(0, 1, ([l, sep]) => (l as Value[]).map((x) => show(x)).join(sep === undefined ? "" : str(sep, "分隔符號"))),
    轉換: method(1, 1, ([l, f], call) => (l as Value[]).map((x) => call(f!, [x]))),
    篩選: method(1, 1, ([l, f], call) => (l as Value[]).filter((x) => truthy(call(f!, [x])))),
    累積: method(2, 2, ([l, init, f], call) => (l as Value[]).reduce((acc, x) => call(f!, [acc, x]), init!)),
    排序: method(0, 1, ([l, key], call) => {
      if (key === undefined) return [...(l as Value[])].sort(compare);
      return (l as Value[]).map((x) => [call(key, [x]), x] as const).sort((a, b) => compare(a[0], b[0])).map((p) => p[1]);
    }),
    插入: method(2, 2, ([l, i, x]) => { (l as Value[]).splice(at((l as Value[]).length, i, (l as Value[]).length + 1), 0, x!); return l!; }),
    移除: method(1, 1, ([l, i]) => (l as Value[]).splice(at((l as Value[]).length, i, (l as Value[]).length), 1)[0]!),
    每個: method(1, 1, ([l, f], call) => { for (const x of [...(l as Value[])]) call(f!, [x]); return null; }),
    找到: method(1, 1, ([l, f], call) => (l as Value[]).find((x) => truthy(call(f!, [x]))) ?? null),
    全部: method(1, 1, ([l, f], call) => (l as Value[]).every((x) => truthy(call(f!, [x])))),
    任一: method(1, 1, ([l, f], call) => (l as Value[]).some((x) => truthy(call(f!, [x])))),
    去重: method(0, 0, ([l]) => (l as Value[]).reduce<Value[]>((out, x) => (out.some((y) => equal(x, y)) ? out : [...out, x]), [])),
    攤平: method(0, 0, ([l]) => (l as Value[]).flatMap((x) => (Array.isArray(x) ? x : [x]))),
    配對: method(1, 1, ([l, other]) => {
      const b = Array.isArray(other) ? other : bad(`要配對的必須是清單，但拿到的是${typeName(other!)}`);
      return (l as Value[]).slice(0, b.length).map((x, i) => [x, b[i]!]);
    }),
    分組: method(1, 1, ([l, f], call) => {
      const groups: Dict = new Map();
      for (const x of l as Value[]) {
        const key = toKey(call(f!, [x]));
        const group = groups.get(key) as Value[] | undefined;
        if (group) group.push(x); else groups.set(key, [x]);
      }
      return groups;
    }),
    分塊: method(1, 1, ([l, n]) => {
      const size = int(n, "每塊的大小");
      if (size < 1) bad("每塊至少要有 1 個");
      const all = l as Value[];
      return Array.from({ length: Math.ceil(all.length / size) }, (_, i) => all.slice(i * size, (i + 1) * size));
    }),
    洗牌: method(0, 0, ([l]) => {
      const out = [...(l as Value[])];
      for (let i = out.length - 1; i > 0; i--) {
        const j = Math.floor(chance.random() * (i + 1));
        [out[i], out[j]] = [out[j]!, out[i]!];
      }
      return out;
    }),
    總和: method(0, 0, ([l]) => finite((l as Value[]).reduce<number>((a, x) => a + num(x, "清單裡的每個值"), 0))),
  },
  字典: {
    長度: method(0, 0, ([d]) => (d as Dict).size),
    鍵: method(0, 0, ([d]) => [...(d as Dict).keys()]),
    值: method(0, 0, ([d]) => [...(d as Dict).values()]),
    包含: method(1, 1, ([d, k]) => (d as Dict).has(toKey(k!))),
    取得: method(1, 2, ([d, k, other]) => (d as Dict).get(toKey(k!)) ?? other ?? null),
    項目: method(0, 0, ([d]) => [...(d as Dict)].map(([k, v]) => [k, v])),
    合併: method(1, 1, ([d, other]) => new Map([...(d as Dict), ...(other instanceof Map ? other : bad(`要合併的必須是字典，但拿到的是${typeName(other!)}`))])),
    刪除: method(1, 1, ([d, k]) => (d as Dict).delete(toKey(k!))),
  },
};

export function globals(host: Host): Map<string, Value> {
  const math = (name: string, f: (n: number) => number) =>
    new Native(name, 1, 1, ([n]) => { const r = f(num(n, "參數")); return Number.isNaN(r) ? bad("這個數字無法計算") : finite(r); });
  const extreme = (name: string, sign: number) =>
    new Native(name, 1, Infinity, (args) => {
      const xs = args.length === 1 && Array.isArray(args[0]) ? args[0] : args;
      if (!xs.length) bad(`「${name}」需要至少一個值`);
      return xs.reduce((a, b) => (compare(b, a) * sign > 0 ? b : a));
    });
  const files = () => host.files ?? bad("這個環境不能讀寫檔案，請改用命令列或 VS Code 執行");
  const natives = [
    new Native("印出", 0, Infinity, (args, call) => { host.print(args.map((a) => text(a, call)).join(" ")); return null; }),
    new Native("輸入", 0, 1, ([p]) => {
      if (!host.input) return bad("這個環境不支援「輸入」，請改用命令列執行");
      return host.input(p === undefined ? "" : show(p));
    }),
    new Native("長度", 1, 1, ([v]) => {
      const m = v instanceof Instance ? undefined : METHODS[typeName(v!)]?.["長度"];
      return m ? m.run([v!], () => null) : bad(`${typeName(v!)}沒有長度`);
    }),
    new Native("型別", 1, 1, ([v]) => typeName(v!)),
    new Native("字串", 1, 1, ([v], call) => text(v!, call)),
    new Native("數字", 1, 1, ([v]) => {
      if (typeof v === "number") return v;
      const text = str(v, "參數").normalize("NFKC").trim();
      // 看不懂就回傳「空」，讓程式自己決定怎麼處理
      return /^[+-]?\d+(\.\d+)?$/.test(text) ? Number(text) : null;
    }),
    new Native("中文數字", 1, 1, ([n]) => chineseNumber(num(n, "參數"))),
    math("絕對值", Math.abs), math("平方根", Math.sqrt),
    math("無條件捨去", Math.floor), math("無條件進位", Math.ceil), math("四捨五入", Math.round),
    extreme("最大", 1), extreme("最小", -1),
    new Native("隨機", 0, 2, ([a, b]) => {
      if (a === undefined) return chance.random();
      if (b === undefined) return bad("「隨機」要不給參數，或給起點和終點兩個參數");
      const from = int(a, "起點"), to = int(b, "終點");
      if (to < from) bad("「隨機」的終點不能小於起點");
      return from + Math.floor(chance.random() * (to - from + 1));
    }),
    new Native("時間", 0, 0, () => chance.now()),
    new Native("現在", 0, 0, () => {
      const d = new Date(chance.now());
      return new Map<string, Value>([
        ["年", d.getFullYear()], ["月", d.getMonth() + 1], ["日", d.getDate()], ["星期", "日一二三四五六"[d.getDay()]!],
        ["時", d.getHours()], ["分", d.getMinutes()], ["秒", d.getSeconds()],
      ]);
    }),
    math("正弦", Math.sin), math("餘弦", Math.cos), math("正切", Math.tan), math("對數", Math.log),
    new Native("是一種", 2, 2, ([v, c]) => {
      if (!(c instanceof Class)) return bad(`「是一種」的第二個參數必須是類別，但拿到的是${typeName(c!)}`);
      if (!(v instanceof Instance)) return false;
      for (let k: Class | null = v.cls; k; k = k.parent) if (k === c) return true;
      return false;
    }),
    new Native("轉JSON", 1, 2, ([v, indent]) => JSON.stringify(toJson(v!), null, indent === undefined ? 0 : int(indent, "縮排"))),
    new Native("解析JSON", 1, 1, ([v]) => {
      const text = str(v, "參數");
      let data: unknown;
      try { data = JSON.parse(text); } catch { return bad("這段文字不是正確的 JSON"); }
      return fromJson(data);
    }),
    new Native("斷言", 1, 2, ([ok, message]) => (truthy(ok!) ? null : bad(message === undefined ? "斷言不成立" : show(message)))),
    new Native("斷言相等", 2, 2, ([actual, expected]) =>
      (equal(actual!, expected!) ? null : bad(`應該是 ${show(expected!, true)}，但得到 ${show(actual!, true)}`))),
    new Native("讀檔", 1, 1, ([p]) => files().read(str(p, "檔案路徑"))),
    new Native("寫檔", 2, 2, ([p, text]) => { files().write(str(p, "檔案路徑"), show(text!)); return null; }),
    new Native("檔案存在", 1, 1, ([p]) => files().exists(str(p, "檔案路徑"))),
  ];
  return new Map<string, Value>([...natives.map((f) => [f.name, f] as const), ["圓周率", Math.PI], ["畫筆", turtle(host.draw, { bad, num, show, save: (p, t) => files().write(p, t) })]]);
}
