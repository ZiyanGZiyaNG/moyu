export interface Source { name: string; text: string }

/** 所有會顯示給使用者的錯誤。pos 是原始碼中的字元位移。 */
export class MoyuError extends Error {
  kind: string;
  pos: number;
  /** 由「拋出」產生時，保留原本的值 */
  payload: unknown;
  /** 呼叫過程，由內到外：在哪個函式裡、從哪裡被呼叫 */
  trace: { name: string; pos: number; source: Source }[] = [];
  /** 錯誤發生在哪一份原始碼（主程式或匯入的模組） */
  source: Source | null = null;
  constructor(kind: string, message: string, pos: number, payload?: unknown) {
    super(message);
    this.kind = kind;
    this.pos = pos;
    this.payload = payload;
  }
}

export function locate(source: string, pos: number): { line: number; col: number; text: string } {
  const before = source.slice(0, pos);
  const line = before.split("\n").length;
  const start = before.lastIndexOf("\n") + 1;
  const end = source.indexOf("\n", pos);
  return { line, col: pos - start + 1, text: source.slice(start, end < 0 ? undefined : end) };
}

const isWide = (ch: string) => /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]|[\ud840-\ud87f][\udc00-\udfff]/.test(ch);

/** caret：是否用 ^ 指出位置；只有全形字剛好兩格寬的環境（終端機）才對得準 */
export function formatError(source: string, err: MoyuError, caret = true): string {
  const main = source;
  source = err.source?.text ?? main;
  const where = source === main ? "" : `${err.source!.name.split(/[\\/]/).pop()} `;
  const { line, col, text } = locate(source, err.pos);
  const label = `${line} | `;
  // 全形字佔兩格，插入符號要跟著對齊
  const pad = [...text.slice(0, col - 1)].map((c) => (c === "\t" ? "\t" : isWide(c) ? "  " : " ")).join("");
  const shown = err.trace.slice(0, 5).map((t) => `\n  在「${t.name}」裡，由第 ${locate(t.source.text, t.pos).line} 行呼叫`);
  if (err.trace.length > 5) shown.push(`\n  ……還有 ${err.trace.length - 5} 層`);
  return `${err.kind}（${where}第 ${line} 行，第 ${col} 字）：${err.message}\n${label}${text}${caret ? `\n${" ".repeat(label.length)}${pad}^` : ""}${shown.join("")}`;
}

/** 從候選名稱中找出最像的一個，用於「你是不是想寫……」 */
export function suggest(name: string, candidates: Iterable<string>): string | undefined {
  let best: string | undefined;
  let bestScore = Infinity;
  for (const c of candidates) {
    const d = distance([...name], [...c]);
    if (d < bestScore && d < Math.max([...name].length, [...c].length) && d <= 2) {
      best = c;
      bestScore = d;
    }
  }
  return best;
}

function distance(a: string[], b: string[]): number {
  let row = b.map((_, i) => i + 1);
  row.unshift(0);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    row = next;
  }
  return row[b.length]!;
}
