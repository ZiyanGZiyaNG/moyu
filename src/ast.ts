export interface Name { name: string; pos: number }
export interface Param extends Name { value: Expr | null; rest: boolean }

export type Expr =
  | { type: "literal"; value: number | string | boolean | null; pos: number }
  | { type: "template"; parts: (string | Expr)[]; pos: number }
  | { type: "name"; name: string; pos: number }
  | { type: "list"; items: Expr[]; pos: number }
  | { type: "dict"; entries: { key: Expr; value: Expr }[]; pos: number }
  | { type: "unary"; op: string; operand: Expr; pos: number }
  | { type: "binary"; op: string; left: Expr; right: Expr; pos: number }
  | { type: "logical"; op: "&&" | "||" | "??"; left: Expr; right: Expr; pos: number }
  | { type: "cond"; test: Expr; then: Expr; otherwise: Expr; pos: number }
  | { type: "call"; callee: Expr; args: Expr[]; pos: number }
  /** 只會出現在清單與呼叫的參數裡 */
  | { type: "spread"; value: Expr; pos: number }
  | { type: "super"; name: string; pos: number }
  | { type: "index"; object: Expr; index: Expr; pos: number }
  | { type: "member"; object: Expr; name: string; pos: number }
  | FunctionExpr
  | { type: "match"; subject: Expr; arms: Arm[]; pos: number };

export interface FunctionExpr { type: "function"; name: string; params: Param[]; body: Stmt[]; pos: number }

/** patterns 與 guard 都是 null 時代表「其他」 */
export interface Arm { patterns: Expr[] | null; guard: Expr | null; body: Expr }

export type Target = Extract<Expr, { type: "name" | "index" | "member" }>;

export type Stmt =
  | { type: "let"; name: Name; constant: boolean; value: Expr; pos: number }
  | { type: "unpack"; kind: "list" | "dict"; names: (Name & { key: string; short: boolean })[]; rest: Name | null; constant: boolean; value: Expr; pos: number }
  | { type: "class"; name: Name; parent: Expr | null; methods: FunctionExpr[]; pos: number }
  /** all：整個模組的名稱；names：只取其中幾個 */
  | { type: "import"; path: string; all: Name | null; names: Name[]; pos: number }
  | { type: "assign"; target: Target; op: string | null; value: Expr; pos: number }
  | { type: "assignList"; targets: Target[]; value: Expr; pos: number }
  | { type: "expr"; expr: Expr; pos: number }
  /** 平常只登記，用測試模式執行時才會跑 */
  | { type: "test"; name: string; body: Stmt[]; pos: number }
  | { type: "block"; body: Stmt[]; pos: number }
  | { type: "if"; test: Expr; then: Stmt[]; otherwise: Stmt[] | null; pos: number }
  | { type: "while"; test: Expr; body: Stmt[]; pos: number }
  | { type: "for"; names: Name[]; iterable: Expr; body: Stmt[]; pos: number }
  | { type: "repeat"; count: Expr; body: Stmt[]; pos: number }
  | { type: "return"; value: Expr | null; pos: number }
  | { type: "break"; pos: number }
  | { type: "continue"; pos: number }
  | { type: "throw"; value: Expr; pos: number }
  | { type: "try"; body: Stmt[]; name: Name | null; handler: Stmt[]; pos: number };
