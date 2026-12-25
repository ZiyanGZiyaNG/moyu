import { Native, type Dict, type Value } from "./values.ts";

/** 座標以畫面中央為原點，往右、往上為正 */
export type Shape =
  | { type: "line"; points: [number, number][]; color: string; width: number }
  | { type: "fill"; points: [number, number][]; color: string }
  | { type: "text"; at: [number, number]; text: string; color: string; size: number };

const COLORS: Record<string, string> = {
  黑: "#1a1f22", 白: "#ffffff", 紅: "#c8322b", 橙: "#e07a1f", 黃: "#e6b800", 綠: "#2e8b57", 藍: "#2563b8",
  紫: "#7b4fb0", 粉: "#e58aa8", 灰: "#8a9296", 棕: "#8b5a2b", 青: "#1f9aa5",
};
const MAX_SHAPES = 50_000;

interface Tools {
  bad(message: string): never;
  num(v: Value | undefined, what: string): number;
  show(v: Value): string;
  save(path: string, text: string): void;
}

/** 內建的「畫筆」：一個裝著函式的字典 */
export function turtle(draw: ((s: Shape) => void) | undefined, { bad, num, show, save }: Tools): Dict {
  let x = 0, y = 0, heading = 90, down = true, color = COLORS["黑"]!, width = 2;
  let outline: [number, number][] | null = null;
  const shapes: Shape[] = [];

  const add = (s: Shape) => {
    if (shapes.length >= MAX_SHAPES) bad(`畫太多東西了，最多 ${MAX_SHAPES} 筆`);
    shapes.push(s);
    draw?.(s);
  };
  const go = (nx: number, ny: number) => {
    if (!Number.isFinite(nx) || !Number.isFinite(ny)) bad("畫筆跑得太遠了");
    if (down) add({ type: "line", points: [[x, y], [nx, ny]], color, width });
    x = nx;
    y = ny;
    outline?.push([x, y]);
  };
  const forward = (n: number) => {
    const a = (heading * Math.PI) / 180;
    go(x + n * Math.cos(a), y + n * Math.sin(a));
  };
  const parse = (v: Value | undefined): string => {
    if (typeof v === "string") {
      const named = COLORS[v.replace(/色$/, "")];
      if (named) return named;
      if (/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(v)) return v;
    }
    return bad(`不認識的顏色 ${show(v ?? null)}；可以用${Object.keys(COLORS).join("、")}，或「#ff8800」這種寫法`);
  };
  /** 圓在畫筆左邊，從目前的位置出發再回到原點 */
  const circle = (r: number) => {
    const a = ((heading + 90) * Math.PI) / 180;
    const cx = x + r * Math.cos(a), cy = y + r * Math.sin(a);
    const points = Array.from({ length: 73 }, (_, i): [number, number] => {
      const t = a + Math.PI + (i * Math.PI) / 36;
      return [cx + r * Math.cos(t), cy + r * Math.sin(t)];
    });
    if (points.some((p) => !Number.isFinite(p[0]) || !Number.isFinite(p[1]))) bad("圓太大了");
    if (down) add({ type: "line", points, color, width });
    outline?.push(...points);
  };

  const list: [string, number, number, (args: Value[]) => Value | void][] = [
    ["前進", 1, 1, ([n]) => forward(num(n, "距離"))],
    ["後退", 1, 1, ([n]) => forward(-num(n, "距離"))],
    ["左轉", 1, 1, ([n]) => { heading += num(n, "角度"); }],
    ["右轉", 1, 1, ([n]) => { heading -= num(n, "角度"); }],
    ["朝向", 1, 1, ([n]) => { heading = num(n, "角度"); }],
    ["移到", 2, 2, ([a, b]) => go(num(a, "橫座標"), num(b, "縱座標"))],
    ["抬筆", 0, 0, () => { down = false; }],
    ["落筆", 0, 0, () => { down = true; }],
    ["顏色", 1, 1, ([c]) => { color = parse(c); }],
    ["粗細", 1, 1, ([n]) => {
      width = num(n, "粗細");
      if (width <= 0 || width > 1000) bad("粗細必須大於 0，而且不超過 1000");
    }],
    ["圓", 1, 1, ([r]) => circle(num(r, "半徑"))],
    ["開始填色", 0, 0, () => { outline = [[x, y]]; }],
    ["結束填色", 0, 0, () => {
      if (!outline) return bad("要先「開始填色」才能「結束填色」");
      if (outline.length > 2) add({ type: "fill", points: outline, color });
      outline = null;
    }],
    ["寫字", 1, 2, ([t, size]) => {
      const s = size === undefined ? 20 : num(size, "字的大小");
      if (s <= 0 || s > 1000) bad("字的大小必須大於 0，而且不超過 1000");
      add({ type: "text", at: [x, y], text: show(t!), color, size: s });
    }],
    ["位置", 0, 0, () => [x, y]],
    ["存檔", 1, 1, ([p]) => (typeof p === "string" ? save(p, toSvg(shapes)) : bad("檔案路徑必須是字串"))],
  ];
  return new Map(list.map(([name, min, max, f]) => [name, new Native(name, min, max, (args) => f(args) ?? null)]));
}

export interface Bounds { left: number; right: number; bottom: number; top: number }

/** 剛好包住所有圖形的範圍；太小時至少 200×200，畫一小條線才不會被放到超大 */
export function bounds(shapes: Shape[]): Bounds {
  const b = { left: Infinity, right: -Infinity, bottom: Infinity, top: -Infinity };
  const include = (x: number, y: number) => {
    b.left = Math.min(b.left, x);
    b.right = Math.max(b.right, x);
    b.bottom = Math.min(b.bottom, y);
    b.top = Math.max(b.top, y);
  };
  for (const s of shapes) {
    if (s.type === "text") {
      // 中文字大約是正方形，用字數估計寬度
      include(s.at[0], s.at[1] - s.size * 0.3);
      include(s.at[0] + [...s.text].length * s.size, s.at[1] + s.size);
    } else {
      const m = s.type === "line" ? s.width / 2 : 0;
      for (const [x, y] of s.points) { include(x - m, y - m); include(x + m, y + m); }
    }
  }
  if (b.left > b.right) include(0, 0);
  const widen = (low: "left" | "bottom", high: "right" | "top") => {
    const more = Math.max(200 - (b[high] - b[low]), 0) / 2 + 12;
    b[low] -= more;
    b[high] += more;
  };
  widen("left", "right");
  widen("bottom", "top");
  return b;
}

const escape = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

export function toSvg(shapes: Shape[]): string {
  const b = bounds(shapes);
  const n = (v: number) => String(Math.round(v * 100) / 100);
  const path = (points: [number, number][]) => points.map(([x, y]) => `${n(x)},${n(-y)}`).join(" ");
  const body = shapes.map((s) => {
    switch (s.type) {
      case "line": return `<polyline points="${path(s.points)}" fill="none" stroke="${s.color}" stroke-width="${n(s.width)}" stroke-linecap="round" stroke-linejoin="round"/>`;
      case "fill": return `<polygon points="${path(s.points)}" fill="${s.color}"/>`;
      case "text": return `<text x="${n(s.at[0])}" y="${n(-s.at[1])}" font-size="${n(s.size)}" font-family="sans-serif" fill="${s.color}">${escape(s.text)}</text>`;
    }
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${n(b.left)} ${n(-b.top)} ${n(b.right - b.left)} ${n(b.top - b.bottom)}">\n${body.join("\n")}\n</svg>\n`;
}
