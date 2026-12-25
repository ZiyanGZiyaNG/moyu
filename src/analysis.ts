import { METHODS, globals } from "./builtins.ts";
import type { Decl } from "./compiler.ts";
import { MoyuError, locate } from "./errors.ts";
import { checkTypes, type Problem } from "./types.ts";
import { parse } from "./parser.ts";
import { KEYWORDS, Lexer, tokenize, type Token } from "./lexer.ts";
import { Native, type Dict } from "./values.ts";
import { VM } from "./vm.ts";

/** 給編輯器用的分析：不執行程式，也不依賴任何編輯器的 API */
export interface Analysis {
  decls: Decl[];
  errors: MoyuError[];
  /** 型別檢查找到的問題。程式仍然能執行，但跑到那裡就會出錯 */
  problems: Problem[];
}

export function analyze(text: string): Analysis {
  const report: Analysis = { decls: [], errors: [], problems: [] };
  try {
    new VM({ print() {} }).compile(text, "", undefined, report);
    if (!report.errors.length) report.problems = checkTypes(parse(text), report.decls);
  } catch (e) {
    if (!(e instanceof MoyuError)) throw e;
    report.errors.push(e);
  }
  report.errors.sort((a, b) => a.pos - b.pos);
  return report;
}

/** 名稱在原始碼裡的結尾位置 */
export function wordEnd(text: string, pos: number): number {
  return pos + (/^[\p{L}\p{N}\p{M}_]+/u.exec(text.slice(pos))?.[0].length ?? 1);
}

/** 位置上的宣告：不管游標放在宣告處還是使用處都找得到 */
export function declarationAt(a: Analysis, text: string, pos: number): Decl | undefined {
  return a.decls.find((d) => [d.pos, ...d.refs].some((p) => pos >= p && pos <= wordEnd(text, p)));
}

/** 宣告了卻從來沒用到的區域變數。全域名稱可能被其他檔案匯入，參數可能是刻意留著的 */
export function unused(a: Analysis): Decl[] {
  return a.decls.filter((d) => !d.global && !d.refs.length && !["參數", "方法"].includes(d.kind) && !d.name.startsWith("_"));
}

export interface Edit { start: number; end: number; text: string }

/** 改名要修改的地方；不能改時回傳原因 */
export function rename(a: Analysis, text: string, pos: number, name: string): Edit[] | string {
  const decl = declarationAt(a, text, pos);
  if (!decl) return "這裡沒有可以改名的名稱";
  if (decl.kind === "方法") return "方法可能從任何地方呼叫，請手動改名";
  if (decl.alias === "匯出") return "這個名稱是從別的檔案匯入的，請到原本的檔案改名";
  const list = (() => { try { return tokenize(name); } catch { return []; } })();
  if (list.length !== 2 || list[0]!.kind !== "ident" || list[0]!.text !== name) return `「${name}」不能當作名稱`;
  const edits = [decl.pos, ...decl.refs].sort((x, y) => x - y).map((start): Edit => ({
    start, end: wordEnd(text, start),
    text: start === decl.pos && decl.alias === "欄位" ? `${decl.name}: ${name}` : name,
  }));
  // 重新分析改名後的程式：每個宣告的使用次數都不變，才表示沒有和其他名稱撞在一起
  const after = analyze(edits.reduceRight((t, e) => t.slice(0, e.start) + e.text + t.slice(e.end), text));
  const shape = (x: Analysis) => `${x.errors.length}/${x.decls.map((d) => d.refs.length).join()}`;
  return shape(after) === shape(a) ? edits : `改成「${name}」會和其他名稱衝突`;
}

/** 宣告上方緊鄰的註解 */
export function documentation(text: string, decl: Decl): string {
  const lines = text.split("\n");
  const out: string[] = [];
  for (let i = locate(text, decl.pos).line - 2; i >= 0; i--) {
    const m = /^\s*(?:[#＃]|\/\/|／／)\s?(.*)$/.exec(lines[i]!);
    if (!m) break;
    out.unshift(m[1]!);
  }
  return out.join("\n");
}

const BUILTIN_DOCS: Record<string, string> = {
  印出: "印出(值, ...)　把值顯示出來，多個值用空格隔開",
  輸入: "輸入(提示)　讀一行文字，沒有更多輸入時得到「空」",
  長度: "長度(值)　字串、清單或字典的長度",
  型別: "型別(值)　型別的名稱，例如「數字」",
  字串: "字串(值)　轉成字串",
  數字: "數字(文字)　轉成數字，看不懂時得到「空」",
  中文數字: "中文數字(整數)　例如 120 變成「一百二十」",
  絕對值: "絕對值(數)",
  平方根: "平方根(數)",
  無條件捨去: "無條件捨去(數)",
  無條件進位: "無條件進位(數)",
  四捨五入: "四捨五入(數)",
  正弦: "正弦(弧度)",
  餘弦: "餘弦(弧度)",
  正切: "正切(弧度)",
  對數: "對數(數)　自然對數",
  圓周率: "圓周率　3.14159……",
  最大: "最大(清單) 或 最大(值, ...)",
  最小: "最小(清單) 或 最小(值, ...)",
  隨機: "隨機()　0 到 1 之間的小數；隨機(起點, 終點)　包含頭尾的整數",
  時間: "時間()　從 1970 年起經過的毫秒數",
  現在: "現在()　有年、月、日、星期、時、分、秒的字典",
  是一種: "是一種(物件, 類別)　物件是不是這個類別或它的子類別",
  轉JSON: "轉JSON(值, 縮排)",
  解析JSON: "解析JSON(文字)",
  畫筆: "畫筆　用程式畫圖，例如 畫筆.前進(100)、畫筆.左轉(90)",
  斷言: "斷言(條件, 訊息)　條件不成立時出錯，用在「測試」裡",
  斷言相等: "斷言相等(實際, 預期)　兩個值不同時出錯",
  讀檔: "讀檔(路徑)　整個檔案的文字",
  寫檔: "寫檔(路徑, 文字)　覆蓋整個檔案",
  檔案存在: "檔案存在(路徑)",
};

export interface Suggestion {
  name: string;
  kind: Decl["kind"] | "關鍵字" | "內建" | "欄位";
  detail: string;
}

const PEN = globals({ print() {} }).get("畫筆")!;
const BUILTINS: Suggestion[] = [...globals({ print() {} })].map(([name, v]) => ({
  name, kind: "內建", detail: BUILTIN_DOCS[name] ?? (v instanceof Native ? `${name}(…)` : name),
}));

export const builtinDoc = (name: string): string | undefined => BUILTINS.find((b) => b.name === name)?.detail;

/** 打到一半的程式也要能切詞，所以忽略結尾的錯誤 */
function tokens(text: string): Token[] {
  const out: Token[] = [];
  try { new Lexer(text).run(false, out); } catch { /* 保留已經切好的部分 */ }
  const flat = (list: Token[]): Token[] => list.flatMap((t) => [t, ...(t.parts ?? []).flatMap((p) => (typeof p === "string" ? [] : flat(p)))]);
  return flat(out);
}

export function complete(a: Analysis, text: string, pos: number): Suggestion[] {
  const before = /([.．]?)\s*[\p{L}\p{N}\p{M}_]*$/u.exec(text.slice(Math.max(0, pos - 100), pos))!;
  const unique = (list: Suggestion[]) => [...new Map(list.map((s) => [s.name, s])).values()];
  if (before[1]) {
    // 不知道「.」前面是什麼型別，所以列出所有方法，以及檔案裡用過的欄位
    const all = tokens(text);
    const at = pos - before[0].length;
    const fields = all.filter((t, i) => t.kind === "ident" && t.start !== at + 1 && !(pos >= t.start && pos <= t.end)
      && ((all[i - 1]?.kind === "op" && all[i - 1]!.text === ".") || (all[i + 1]?.kind === "op" && all[i + 1]!.text === ":")));
    return unique([
      ...Object.entries(METHODS).flatMap(([type, m]) => Object.keys(m).map((name): Suggestion => ({
        name, kind: "方法", detail: Object.entries(METHODS).filter(([, x]) => Object.hasOwn(x, name)).map(([t]) => t).join("、") || type,
      }))),
      ...[...(PEN as Dict).keys()].map((name): Suggestion => ({ name, kind: "方法", detail: "畫筆" })),
      ...fields.map((t): Suggestion => ({ name: t.text, kind: "欄位", detail: "欄位" })),
      ...a.decls.filter((d) => d.kind === "方法").map((d): Suggestion => ({ name: d.name, kind: d.kind, detail: d.signature })),
    ]);
  }
  return unique([
    ...BUILTINS,
    ...[...KEYWORDS, "且", "或", "非", "等於", "不等於", "大於", "小於", "大於等於", "小於等於"].map((name): Suggestion => ({ name, kind: "關鍵字", detail: "" })),
    ...a.decls.filter((d) => d.kind !== "方法").map((d): Suggestion => ({ name: d.name, kind: d.kind, detail: d.signature || d.kind })),
  ]);
}

/** 整理縮排與行尾空白。不會增減換行，也不會動到字串內容；語法有錯時原樣奉還 */
export function format(text: string, unit = "    "): string {
  let list: Token[];
  try { list = tokenize(text); } catch { return text; }
  const lines = text.split("\n");
  const starts: number[] = [];
  let offset = 0;
  for (const l of lines) { starts.push(offset); offset += l.length + 1; }
  const insideString = (p: number) => list.some((t) => t.kind === "string" && t.start < p && p < t.end);
  let depth = 0;
  let i = 0;
  return lines.map((line, n) => {
    const start = starts[n]!;
    const end = start + line.length;
    const frozen = insideString(start);
    const mine: Token[] = [];
    while (i < list.length && list[i]!.kind !== "eof" && list[i]!.start < end) mine.push(list[i++]!);
    let closers = 0;
    while (mine[closers]?.kind === "op" && ")]}".includes(mine[closers]!.text)) closers++;
    const chained = mine[0]?.kind === "op" && [".", "|>"].includes(mine[0].text) ? 1 : 0;
    const level = Math.max(0, depth - closers) + chained;
    let net = 0;
    for (const t of mine) {
      if (t.kind !== "op") continue;
      if ("([{".includes(t.text)) net++;
      else if (")]}".includes(t.text)) net--;
    }
    depth = Math.max(0, depth + net);
    const tail = insideString(end) ? line : line.trimEnd();
    if (frozen) return tail;
    const body = tail.trimStart();
    return body ? unit.repeat(level) + body : "";
  }).join("\n");
}
