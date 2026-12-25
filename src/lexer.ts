import { MoyuError } from "./errors.ts";

export type TokenKind = "number" | "string" | "ident" | "keyword" | "op" | "eof";

export interface Token {
  kind: TokenKind;
  /** 正規化後的文字：全形符號、中文運算子都會轉成同一種寫法 */
  text: string;
  start: number;
  end: number;
  /** 前面是否換行（在小括號與中括號內不算） */
  newline: boolean;
  value?: number;
  /** 運算子是用中文寫的（例如「非」） */
  word?: boolean;
  /** 字串內容：純文字與插值（插值已切成 token）交錯 */
  parts?: (string | Token[])[];
}

export const KEYWORDS = new Set([
  "令", "定", "函式", "回傳", "如果", "否則", "當", "對於", "在", "重複", "次",
  "跳出", "繼續", "真", "假", "空", "匹配", "其他", "嘗試", "捕捉", "拋出", "到",
  "匯入", "類別", "繼承", "自己", "上層",
]);

const WORD_OPS: Record<string, string> = {
  且: "&&", 或: "||", 非: "!", 等於: "==", 不等於: "!=",
  大於: ">", 小於: "<", 大於等於: ">=", 小於等於: "<=",
};

const CHAR_MAP: Record<string, string> = {
  "。": ";", "、": ",", "【": "[", "】": "]", "×": "*", "÷": "/",
  "≠": "!=", "≤": "<=", "≥": ">=", "→": "=>", "\u3000": " ",
};

const OPS = [
  "...", "**", "??", "|>", "==", "!=", "<=", ">=", "=>", "&&", "||", "+=", "-=", "*=", "/=",
  "+", "-", "*", "/", "%", "<", ">", "=", "!", "(", ")", "[", "]", "{", "}", ",", ":", ";", ".", "?",
];

const QUOTES: Record<string, string> = { "「": "」", "『": "』", '"': '"', "“": "”" };
const ESCAPES: Record<string, string> = { n: "\n", t: "\t" };
const ID_START = /[\p{L}_]/u;
const ID_PART = /[\p{L}\p{N}\p{M}_]/u;

/** 把全形 ASCII 轉成半形，再套用中文標點對照 */
function normalize(ch: string): string {
  const code = ch.charCodeAt(0);
  if (code >= 0xff01 && code <= 0xff5e) return String.fromCharCode(code - 0xfee0);
  return CHAR_MAP[ch] ?? ch;
}

export class Lexer {
  src: string;
  pos: number;

  constructor(src: string, pos = 0) {
    this.src = src;
    this.pos = pos;
  }

  /** inString 為真時，遇到不成對的 } 就結束（字串插值用） */
  run(inString = false, out: Token[] = []): Token[] {
    const brackets: string[] = [];
    let newline = false;
    const push = (kind: TokenKind, text: string, start: number, extra: Partial<Token> = {}) => {
      out.push({ kind, text, start, end: this.pos, newline, ...extra });
      newline = false;
    };

    while (this.pos < this.src.length) {
      const start = this.pos;
      const raw = String.fromCodePoint(this.src.codePointAt(start)!);
      const ch = normalize(raw);

      if (raw === "\n") {
        const top = brackets.at(-1);
        if (top !== "(" && top !== "[") newline = true;
        this.pos++;
        continue;
      }
      if (/\s|\ufeff/.test(ch)) { this.pos++; continue; }
      if (ch === "#" || (ch === "/" && normalize(this.src[start + 1] ?? "") === "/")) {
        const end = this.src.indexOf("\n", start);
        this.pos = end < 0 ? this.src.length : end;
        continue;
      }
      if (/[0-9]/.test(ch)) {
        const value = this.number();
        push("number", String(value), start, { value });
        continue;
      }
      if (QUOTES[raw]) {
        const parts = this.string(raw, QUOTES[raw]!);
        push("string", "字串", start, { parts });
        continue;
      }
      // 「1到9」「5次」：緊跟在數字後面的「到」和「次」單獨成詞
      const prev = out.at(-1);
      if ((ch === "到" || ch === "次") && prev?.kind === "number" && prev.end === start) {
        this.pos++;
        push("keyword", ch, start);
        continue;
      }
      if (ID_START.test(ch)) {
        let text = "";
        while (this.pos < this.src.length) {
          const c = String.fromCodePoint(this.src.codePointAt(this.pos)!);
          const n = normalize(c);
          if (!ID_PART.test(n)) break;
          text += n;
          this.pos += c.length;
        }
        if (Object.hasOwn(WORD_OPS, text)) push("op", WORD_OPS[text]!, start, { word: true });
        else push(KEYWORDS.has(text) ? "keyword" : "ident", text, start);
        continue;
      }

      // 「……」與「...」都是展開
      const dots = this.src.startsWith("……", start) ? 2 : /^[.．]{3}/.test(this.src.slice(start, start + 3)) ? 3 : 0;
      if (dots) {
        this.pos += dots;
        push("op", "...", start);
        continue;
      }

      const two = ch.length === 1 ? ch + normalize(this.src[start + 1] ?? "") : ch;
      const op = OPS.includes(two) ? two : OPS.includes(ch) ? ch : undefined;
      if (!op && inString && Object.values(QUOTES).includes(raw)) {
        throw new MoyuError("語法錯誤", "字串裡的 { 是用來放入值的，但少了結尾的 }；要顯示大括號本身請寫 \\{", start);
      }
      if (!op) throw new MoyuError("語法錯誤", `看不懂的符號「${raw}」`, start);
      if (inString && op === "}" && brackets.length === 0) {
        push("eof", "插值結尾", start);
        return out;
      }
      this.pos += ch.length === 1 ? op.length : raw.length;
      if (op === "(" || op === "[" || op === "{") brackets.push(op);
      else if (op === ")" || op === "]" || op === "}") brackets.pop();
      push("op", op, start);
    }

    if (inString) throw new MoyuError("語法錯誤", "字串插值少了結尾的 }", this.src.length);
    push("eof", "程式結尾", this.pos);
    return out;
  }

  private number(): number {
    const start = this.pos;
    let text = "";
    const digits = () => {
      while (/[0-9_]/.test(normalize(this.src[this.pos] ?? ""))) text += normalize(this.src[this.pos++]!);
    };
    digits();
    if (normalize(this.src[this.pos] ?? "") === "." && /[0-9]/.test(normalize(this.src[this.pos + 1] ?? ""))) {
      text += ".";
      this.pos++;
      digits();
    }
    const value = Number(text.replaceAll("_", ""));
    if (!Number.isFinite(value)) throw new MoyuError("語法錯誤", "數字太大了", start);
    return value;
  }

  private string(open: string, close: string): (string | Token[])[] {
    const start = this.pos++;
    const parts: (string | Token[])[] = [];
    let text = "";
    let depth = 1;
    while (this.pos < this.src.length) {
      const ch = this.src[this.pos]!;
      if (ch === "\\") {
        const next = this.src[this.pos + 1] ?? "";
        text += ESCAPES[next] ?? next;
        this.pos += 2;
      } else if (ch === "{") {
        parts.push(text);
        text = "";
        this.pos++;
        parts.push(this.run(true));
        this.pos++; // 跳過 }
      } else {
        if (ch === close && --depth === 0) {
          this.pos++;
          parts.push(text);
          return parts;
        }
        // 「」可以巢狀：「他說「你好」」
        if (ch === open && open !== close) depth++;
        text += ch;
        this.pos++;
      }
    }
    throw new MoyuError("語法錯誤", `字串少了結尾的 ${close}`, start);
  }
}

export const tokenize = (src: string): Token[] => new Lexer(src).run();
