import type { Arm, Expr, FunctionExpr, Name, Param, Stmt, Target } from "./ast.ts";
import { MoyuError } from "./errors.ts";
import { tokenize, type Token } from "./lexer.ts";

const BINARY: Record<string, number> = {
  "|>": 0, "||": 1, "??": 1, "&&": 2, "==": 3, "!=": 3, "<": 4, "<=": 4, ">": 4, ">=": 4, 在: 4,
  到: 5, "+": 6, "-": 6, "*": 7, "/": 7, "%": 7,
};

export class Parser {
  private tokens: Token[];
  private i = 0;
  private loops = 0;
  private functions = 0;
  private blocks = 0;
  /** 目前在哪種方法裡：影響「自己」「上層」「回傳」能不能用 */
  private method: { name: string; child: boolean } | null = null;

  constructor(tokens: Token[], watch = false) {
    this.tokens = tokens;
    if (watch) this.method = { name: "", child: false };
  }

  program(): Stmt[] {
    const body: Stmt[] = [];
    while (this.eat(";"));
    while (this.peek.kind !== "eof") {
      body.push(this.statement());
      this.endStatement();
    }
    return body;
  }

  // ── 工具 ──────────────────────────────────────────────

  private get peek(): Token { return this.tokens[this.i]!; }

  private is(text: string): boolean {
    return this.peek.text === text && (this.peek.kind === "op" || this.peek.kind === "keyword");
  }

  private next(): Token {
    const t = this.peek;
    if (t.kind !== "eof") this.i++;
    return t;
  }

  private eat(text: string): boolean {
    if (!this.is(text)) return false;
    this.i++;
    return true;
  }

  private expect(text: string, where: string): Token {
    if (!this.is(text)) this.fail(`${where}應該要有「${text}」，但看到的是「${this.peek.text}」`);
    return this.next();
  }

  private fail(message: string, pos = this.peek.start): never {
    throw new MoyuError("語法錯誤", message, pos);
  }

  private name(what: string): Name {
    const t = this.peek;
    if (t.kind === "ident") return { name: this.next().text, pos: t.start };
    if (t.kind === "keyword") this.fail(`「${t.text}」是保留字，不能當作${what}`);
    return this.fail(`這裡需要${what}，但看到的是「${t.text}」`);
  }

  private endStatement(): void {
    if (this.is("}") || this.peek.kind === "eof") return;
    if (this.eat(";")) {
      while (this.eat(";"));
      return;
    }
    if (!this.peek.newline) this.fail(`看不懂這裡的「${this.peek.text}」；兩個敘述之間要換行或加上「。」`);
  }

  private block(where: string): Stmt[] {
    this.expect("{", where);
    this.blocks++;
    const body: Stmt[] = [];
    while (this.eat(";"));
    while (!this.is("}")) {
      if (this.peek.kind === "eof") this.fail(`${where}的區塊少了結尾的「}」`);
      body.push(this.statement());
      this.endStatement();
    }
    this.next();
    this.blocks--;
    return body;
  }

  private loopBody(where: string): Stmt[] {
    this.loops++;
    try { return this.block(where); } finally { this.loops--; }
  }

  // ── 敘述 ──────────────────────────────────────────────

  private statement(): Stmt {
    const t = this.peek;
    const pos = t.start;
    if (t.kind === "op" && t.text === "{") return { type: "block", body: this.block("區塊"), pos };
    if (t.kind === "keyword") {
      switch (t.text) {
        case "令":
        case "定": {
          this.next();
          if (this.is("[") || this.is("{")) return this.unpack(t.text === "定", pos);
          const name = this.name("變數名稱");
          this.expect("=", `「${t.text} ${name.name}」後面`);
          return { type: "let", name, constant: t.text === "定", value: this.named(this.expression(), name.name), pos };
        }
        case "函式":
          // 「函式 名稱(...)」是宣告；「函式 (...)」是匿名函式
          if (this.tokens[this.i + 1]?.kind === "ident") {
            this.next();
            const name = this.name("函式名稱");
            return { type: "let", name, constant: true, value: this.functionRest(name.name, pos), pos };
          }
          break;
        case "類別": return this.classStatement();
        case "匯入": return this.importStatement();
        case "如果": return this.ifStatement();
        case "當": {
          this.next();
          const test = this.expression();
          return { type: "while", test, body: this.loopBody("「當」"), pos };
        }
        case "對於": {
          this.next();
          const names = [this.name("變數名稱")];
          if (this.eat(",")) names.push(this.name("變數名稱"));
          this.expect("在", "「對於」的變數後面");
          const iterable = this.expression();
          return { type: "for", names, iterable, body: this.loopBody("「對於」"), pos };
        }
        case "重複": {
          this.next();
          const count = this.expression();
          this.expect("次", "「重複」的次數後面");
          return { type: "repeat", count, body: this.loopBody("「重複」"), pos };
        }
        case "回傳": {
          this.next();
          if (!this.functions) this.fail("「回傳」只能寫在函式裡", pos);
          const empty = this.peek.newline || this.is(";") || this.is("}") || this.peek.kind === "eof";
          if (!empty && this.method?.name === "建立" && this.functions === 1) this.fail("「建立」會自動回傳新的物件，「回傳」後面不能有值");
          return { type: "return", value: empty ? null : this.expression(), pos };
        }
        case "跳出":
        case "繼續":
          this.next();
          if (!this.loops) this.fail(`「${t.text}」只能寫在迴圈裡`, pos);
          return { type: t.text === "跳出" ? "break" : "continue", pos };
        case "拋出":
          this.next();
          return { type: "throw", value: this.expression(), pos };
        case "嘗試": {
          this.next();
          const body = this.block("「嘗試」");
          this.expect("捕捉", "「嘗試」區塊後面");
          const name = this.is("{") ? null : this.name("錯誤變數名稱");
          return { type: "try", body, name, handler: this.block("「捕捉」"), pos };
        }
        case "否則": this.fail("「否則」前面沒有對應的「如果」");
      }
    }

    // 「測試」不是保留字，後面接字串才是測試區塊
    if (t.kind === "ident" && t.text === "測試" && this.tokens[this.i + 1]?.kind === "string" && !this.tokens[this.i + 1]!.newline) {
      if (this.blocks || this.functions) this.fail("「測試」只能寫在程式最外層");
      this.next();
      const { parts } = this.next();
      if (parts!.length !== 1) this.fail("測試的名稱必須是單純的字串", pos);
      return { type: "test", name: parts![0] as string, body: this.inFunction(() => this.block("「測試」")), pos };
    }

    const expr = this.expression();
    const op = this.peek;
    if (expr.type === "list" && this.is("=")) {
      const targets = expr.items.map((x) => this.target(x, x.pos));
      this.next();
      return { type: "assignList", targets, value: this.expression(), pos };
    }
    if (op.kind === "op" && ["=", "+=", "-=", "*=", "/="].includes(op.text)) {
      const target = this.target(expr, op.start);
      this.next();
      return { type: "assign", target, op: op.text === "=" ? null : op.text[0]!, value: this.expression(), pos: op.start };
    }
    return { type: "expr", expr, pos };
  }

  private target(e: Expr, pos: number): Target {
    if (e.type === "name" || e.type === "index" || e.type === "member") return e;
    return this.fail("「=」的左邊必須是變數、索引或欄位；要比較是否相等請用「==」或「等於」", pos);
  }

  /** 令 [甲, 乙, ...其餘] = 清單；令 {姓名, 年齡: 歲} = 字典 */
  private unpack(constant: boolean, pos: number): Stmt {
    const kind = this.next().text === "[" ? "list" : "dict";
    const close = kind === "list" ? "]" : "}";
    const names: (Name & { key: string; short: boolean })[] = [];
    let rest: Name | null = null;
    while (!this.is(close) && !rest) {
      if (kind === "list" && this.eat("...")) rest = this.name("變數名稱");
      else {
        const first = this.name("變數名稱");
        const renamed = kind === "dict" && this.eat(":");
        names.push({ ...(renamed ? this.name("變數名稱") : first), key: first.name, short: kind === "dict" && !renamed });
      }
      if (!this.eat(",")) break;
    }
    if (rest && !this.is(close)) this.fail("「...」只能放在最後");
    this.expect(close, "變數名稱後面");
    if (!names.length && !rest) this.fail("至少要有一個變數名稱", pos);
    this.expect("=", "變數名稱後面");
    return { type: "unpack", kind, names, rest, constant, value: this.expression(), pos };
  }

  private importStatement(): Stmt {
    const pos = this.next().start;
    if (this.blocks || this.functions) this.fail("「匯入」只能寫在程式最外層", pos);
    const word = (w: string, where: string) => {
      if (this.peek.kind !== "ident" || this.peek.text !== w) this.fail(`${where}應該要有「${w}」，但看到的是「${this.peek.text}」`);
      this.next();
    };
    const path = () => {
      const t = this.peek;
      if (t.kind !== "string" || t.parts!.length !== 1) this.fail("「匯入」的檔案路徑必須是單純的字串");
      return this.next().parts![0] as string;
    };
    if (!this.eat("{")) {
      const file = path();
      word("為", "檔案路徑後面");
      return { type: "import", path: file, all: this.name("模組名稱"), names: [], pos };
    }
    const names: Name[] = [];
    while (!this.is("}")) {
      names.push(this.name("要匯入的名稱"));
      if (!this.eat(",")) break;
    }
    this.expect("}", "要匯入的名稱後面");
    word("自", "要匯入的名稱後面");
    return { type: "import", path: path(), all: null, names, pos };
  }

  private classStatement(): Stmt {
    const pos = this.next().start;
    const name = this.name("類別名稱");
    let parent: Expr | null = null;
    if (this.eat("繼承")) {
      const p = this.name("上層類別名稱");
      parent = { type: "name", ...p };
      while (this.eat(".")) {
        const m = this.name("類別名稱");
        parent = { type: "member", object: parent, ...m };
      }
    }
    this.expect("{", `類別「${name.name}」後面`);
    const methods: FunctionExpr[] = [];
    while (this.eat(";"));
    while (!this.is("}")) {
      const t = this.peek;
      if (t.kind === "eof") this.fail(`類別「${name.name}」少了結尾的「}」`);
      if (t.kind !== "ident") this.fail(`類別裡只能寫方法，例如「叫() { …… }」，但看到的是「${t.text}」`);
      this.next();
      if (methods.some((m) => m.name === t.text)) this.fail(`方法「${t.text}」重複了`, t.start);
      const saved = [this.method, this.functions] as const;
      this.method = { name: t.text, child: parent !== null };
      this.functions = 0;
      methods.push(this.functionRest(t.text, t.start));
      [this.method, this.functions] = saved;
      while (this.eat(";"));
    }
    this.next();
    return { type: "class", name, parent, methods, pos };
  }

  private ifStatement(): Stmt {
    const pos = this.next().start;
    const test = this.expression();
    const then = this.block("「如果」");
    let otherwise: Stmt[] | null = null;
    if (this.eat("否則")) otherwise = this.is("如果") ? [this.ifStatement()] : this.block("「否則」");
    return { type: "if", test, then, otherwise, pos };
  }

  // ── 運算式 ────────────────────────────────────────────

  private expression(): Expr {
    const test = this.binary(0);
    if (!this.is("?") || this.peek.newline) return test;
    const pos = this.next().start;
    const then = this.expression();
    this.expect(":", "「?」的第一個結果後面");
    return { type: "cond", test, then, otherwise: this.expression(), pos };
  }

  private binary(min: number): Expr {
    let left = this.unary();
    for (;;) {
      const t = this.peek;
      const level = t.kind === "op" || t.kind === "keyword" ? BINARY[t.text] : undefined;
      if (level === undefined || level < min || (t.newline && t.text !== "|>")) return left;
      this.next();
      const right = this.binary(level + 1);
      // 甲 |> 函(乙) 等於 函(甲, 乙)
      if (t.text === "|>") {
        left = right.type === "call"
          ? { ...right, args: [left, ...right.args] }
          : { type: "call", callee: right, args: [left], pos: t.start };
        continue;
      }
      left = t.text === "&&" || t.text === "||" || t.text === "??"
        ? { type: "logical", op: t.text, left, right, pos: t.start }
        : { type: "binary", op: t.text, left, right, pos: t.start };
    }
  }

  private unary(): Expr {
    const t = this.peek;
    if (t.kind === "op" && t.text === "!") {
      this.next();
      // 「非 甲 等於 乙」讀作「非（甲 等於 乙）」；符號 ! 則只作用在緊鄰的值
      return { type: "unary", op: "!", operand: t.word ? this.binary(3) : this.unary(), pos: t.start };
    }
    if (t.kind === "op" && t.text === "-") {
      this.next();
      return { type: "unary", op: "-", operand: this.unary(), pos: t.start };
    }
    const base = this.postfix(this.primary());
    if (this.is("**") && !this.peek.newline) {
      const pos = this.next().start;
      return { type: "binary", op: "**", left: base, right: this.unary(), pos };
    }
    return base;
  }

  private postfix(expr: Expr): Expr {
    for (;;) {
      const t = this.peek;
      if (this.is(".")) {
        this.next();
        const name = this.peek;
        if (name.kind !== "ident" && name.kind !== "keyword") this.fail("「.」後面需要欄位名稱");
        this.next();
        expr = { type: "member", object: expr, name: name.text, pos: name.start };
      } else if (this.is("(") && !t.newline) {
        this.next();
        expr = { type: "call", callee: expr, args: this.items(")", "函式的參數"), pos: t.start };
      } else if (this.is("[") && !t.newline) {
        this.next();
        const index = this.expression();
        this.expect("]", "索引後面");
        expr = { type: "index", object: expr, index, pos: t.start };
      } else return expr;
    }
  }

  private items(close: string, where: string): Expr[] {
    const out: Expr[] = [];
    while (!this.is(close)) {
      const pos = this.peek.start;
      out.push(this.eat("...") ? { type: "spread", value: this.expression(), pos } : this.expression());
      if (!this.eat(",")) break;
    }
    this.expect(close, `${where}後面`);
    return out;
  }

  private primary(): Expr {
    const t = this.next();
    const pos = t.start;
    if (t.kind === "number") return { type: "literal", value: t.value!, pos };
    if (t.kind === "string") return this.template(t);
    if (t.kind === "ident") {
      if (this.is("=>")) return this.arrow([{ name: t.text, pos, value: null, rest: false }], pos);
      return { type: "name", name: t.text, pos };
    }
    switch (t.kind === "eof" ? "" : t.text) {
      case "真": return { type: "literal", value: true, pos };
      case "假": return { type: "literal", value: false, pos };
      case "空": return { type: "literal", value: null, pos };
      case "自己":
        if (!this.method) this.fail("「自己」只能用在類別的方法裡", pos);
        return { type: "name", name: "自己", pos };
      case "上層": {
        if (!this.method?.child) this.fail("「上層」只能用在有「繼承」的類別方法裡", pos);
        this.expect(".", "「上層」後面");
        const m = this.name("方法名稱");
        return { type: "super", name: m.name, pos: m.pos };
      }
      case "函式": return this.functionRest("匿名函式", pos);
      case "匹配": return this.match(pos);
      case "[": return this.list(pos);
      case "{": return this.dict(pos);
      case "(": {
        if (this.arrowAhead()) return this.arrow(this.params(), pos);
        const inner = this.expression();
        this.expect(")", "括號裡的運算式後面");
        return inner;
      }
    }
    return this.fail(t.kind === "eof" ? "運算式還沒寫完" : `這裡需要一個值，但看到的是「${t.text}」`, pos);
  }

  private list(pos: number): Expr {
    if (this.is("]") || this.is("...")) return { type: "list", items: this.items("]", "清單"), pos };
    const first = this.expression();
    if (this.eat("對於")) return this.comprehension(first, pos);
    const more = this.eat(",") ? this.items("]", "清單") : (this.expect("]", "清單後面"), []);
    return { type: "list", items: [first, ...more], pos };
  }

  /**
   * [甲 * 2 對於 甲 在 清單 如果 甲 > 1] 會改寫成立即呼叫的函式。
   * 裝結果的變數名稱開頭是空白，不可能和使用者的名稱相同
   */
  private comprehension(value: Expr, pos: number): Expr {
    const names = [this.name("變數名稱")];
    if (this.eat(",")) names.push(this.name("變數名稱"));
    this.expect("在", "「對於」的變數後面");
    const iterable = this.expression();
    const test = this.eat("如果") ? this.expression() : null;
    this.expect("]", "清單後面");
    const result: Expr = { type: "name", name: " 結果", pos };
    const add: Stmt = { type: "expr", pos: value.pos, expr: { type: "call", callee: { type: "member", object: result, name: "加入", pos }, args: [value], pos } };
    const body: Stmt[] = [
      { type: "let", name: { name: " 結果", pos }, constant: true, value: { type: "list", items: [], pos }, pos },
      { type: "for", names, iterable, body: test ? [{ type: "if", test, then: [add], otherwise: null, pos: test.pos }] : [add], pos },
      { type: "return", value: result, pos },
    ];
    return { type: "call", callee: { type: "function", name: "清單產生式", params: [], body, pos }, args: [], pos };
  }

  /** 已經吃掉「(」，往後找到對應的「)」，看它後面是不是「=>」 */
  private arrowAhead(): boolean {
    let depth = 1;
    for (let j = this.i; j < this.tokens.length; j++) {
      const t = this.tokens[j]!;
      if (t.kind !== "op") continue;
      if ("([{".includes(t.text)) depth++;
      else if (")]}".includes(t.text) && --depth === 0) {
        const after = this.tokens[j + 1];
        return after?.kind === "op" && after.text === "=>";
      }
    }
    return false;
  }

  private params(): Param[] {
    const names: Param[] = [];
    while (!this.is(")")) {
      const rest = this.eat("...");
      const { name, pos } = this.name("參數名稱");
      if (names.some((p) => p.name === name)) this.fail(`參數「${name}」重複了`, pos);
      const value = !rest && this.eat("=") ? this.expression() : null;
      if (!rest && !value && names.at(-1)?.value) this.fail(`「${name}」前面的參數有預設值，所以它也要有`, pos);
      names.push({ name, pos, value, rest });
      if (rest && !this.is(")")) this.fail("「...」參數只能放在最後");
      if (!this.eat(",")) break;
    }
    this.expect(")", "參數後面");
    return names;
  }

  private arrow(params: Param[], pos: number): Expr {
    this.expect("=>", "參數後面");
    if (this.is("{")) return this.functionBody("匿名函式", params, pos);
    const value = this.inFunction(() => this.expression());
    return { type: "function", name: "匿名函式", params, body: [{ type: "return", value, pos: value.pos }], pos };
  }

  private functionRest(name: string, pos: number): FunctionExpr {
    this.expect("(", `「${name}」後面`);
    return this.functionBody(name, this.params(), pos);
  }

  private functionBody(name: string, params: Param[], pos: number): FunctionExpr {
    return { type: "function", name, params, body: this.inFunction(() => this.block(`函式「${name}」`)), pos };
  }

  /** 函式裡的「跳出」不能影響函式外的迴圈，所以迴圈層數要歸零 */
  private inFunction<T>(parse: () => T): T {
    const saved = this.loops;
    this.loops = 0;
    this.functions++;
    try { return parse(); } finally { this.loops = saved; this.functions--; }
  }

  private named(expr: Expr, name: string): Expr {
    if (expr.type === "function" && expr.name === "匿名函式") expr.name = name;
    return expr;
  }

  private dict(pos: number): Expr {
    const entries: { key: Expr; value: Expr }[] = [];
    while (!this.is("}")) {
      const t = this.next();
      let key: Expr;
      if (t.kind === "ident" || t.kind === "keyword") key = { type: "literal", value: t.text, pos: t.start };
      else if (t.kind === "string") key = this.template(t);
      else if (t.kind === "number") key = { type: "literal", value: t.value!, pos: t.start };
      else this.fail(`字典的鍵必須是名稱、字串或數字，但看到的是「${t.text}」`, t.start);
      this.expect(":", "字典的鍵後面");
      entries.push({ key, value: this.expression() });
      if (!this.eat(",")) break;
    }
    this.expect("}", "字典後面");
    return { type: "dict", entries, pos };
  }

  private match(pos: number): Expr {
    const subject = this.expression();
    this.expect("{", "「匹配」的值後面");
    const arms: Arm[] = [];
    while (!this.is("}")) {
      let patterns: Expr[] | null = null;
      let guard: Expr | null = null;
      if (this.eat("當")) guard = this.expression();
      else if (!this.eat("其他")) {
        patterns = [];
        do patterns.push(this.expression()); while (this.eat(","));
      }
      this.expect("=>", "匹配的條件後面");
      arms.push({ patterns, guard, body: this.expression() });
      if (this.eat(",") || this.eat(";")) continue;
      if (!this.is("}") && !this.peek.newline) this.fail("匹配的每個分支之間要換行或加逗號");
    }
    this.next();
    return { type: "match", subject, arms, pos };
  }

  private template(t: Token): Expr {
    const parts: (string | Expr)[] = [];
    for (const p of t.parts!) {
      if (typeof p === "string") {
        if (p) parts.push(p);
        continue;
      }
      const sub = new Parser(p);
      sub.method = this.method;
      const expr = sub.expression();
      if (sub.peek.kind !== "eof") sub.fail(`字串插值裡看不懂「${sub.peek.text}」`);
      parts.push(expr);
    }
    if (parts.every((p) => typeof p === "string")) return { type: "literal", value: parts.join(""), pos: t.start };
    return { type: "template", parts, pos: t.start };
  }
}

/** watch：除錯器的運算式，可能是在方法裡計算的，所以允許「自己」 */
export const parse = (src: string, watch = false): Stmt[] => new Parser(tokenize(src), watch).program();
