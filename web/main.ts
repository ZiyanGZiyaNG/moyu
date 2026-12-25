import { analyze } from "../src/analysis.ts";
import { bounds, type Shape } from "../src/turtle.ts";
import { disassemble } from "../src/disasm.ts";
import { MoyuError, locate } from "../src/errors.ts";
import { VM } from "../src/vm.ts";
import { GUIDE } from "./guide.ts";
import { highlight } from "./highlight.ts";
import type { TraceStep } from "../src/trace.ts";
import type { Job, Message } from "./worker.ts";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const code = $<HTMLTextAreaElement>("code");
const paint = $("paint");
const lines = $("lines");
const check = $<HTMLButtonElement>("check");
const run = $<HTMLButtonElement>("run");
const examples = $<HTMLSelectElement>("examples");
const output = $("output");
const text = $("text");
const error = $("error");
const jump = $("jump");
const status = $("status");
const DRAFT = "moyu.draft";

// ── 編輯器 ──────────────────────────────────────────────

/** 透過瀏覽器的輸入指令改內容，這樣「復原」才能用 */
function insert(value: string): void {
  code.focus();
  if (!document.execCommand("insertText", false, value)) {
    code.setRangeText(value, code.selectionStart, code.selectionEnd, "end");
    refresh();
  }
}

function replaceAll(value: string): void {
  code.focus();
  code.select();
  insert(value);
  code.setSelectionRange(0, 0);
  code.scrollTo(0, 0);
}

function goTo(pos: number): void {
  code.focus();
  code.setSelectionRange(pos, pos);
  const lineHeight = parseFloat(getComputedStyle(code).lineHeight);
  code.scrollTop = Math.max(0, (locate(code.value, pos).line - 4) * lineHeight);
}

function drawLines(bad = 0): void {
  const count = code.value.split("\n").length;
  lines.replaceChildren(...Array.from({ length: count }, (_, i) => {
    const el = document.createElement("div");
    el.textContent = String(i + 1);
    if (i + 1 === bad) el.className = "bad";
    return el;
  }));
  lines.scrollTop = code.scrollTop;
}

let problem = -1;
function inspect(): void {
  const source = code.value;
  problem = -1;
  try {
    const proto = new VM({ print() {} }).compile(source);
    $("bytecode").textContent = disassemble(proto, source);
    const first = analyze(source).problems[0];
    if (first) {
      const { line } = locate(source, first.pos);
      problem = first.pos;
      check.textContent = `第 ${line} 行執行時會出錯：${first.message}`;
      drawLines(line);
    } else {
      check.textContent = "沒有發現問題";
      drawLines();
    }
  } catch (e) {
    if (!(e instanceof MoyuError)) throw e;
    const { line } = locate(source, e.pos);
    problem = e.pos;
    check.textContent = `第 ${line} 行：${e.message}`;
    $("bytecode").textContent = "程式還有錯誤，修正後才能產生位元碼。";
    drawLines(line);
  }
  check.disabled = problem < 0;
}

let timer = 0;
function refresh(): void {
  if (examples.value && list.find((x) => x.name === examples.value)?.code !== code.value) examples.value = "";
  paint.replaceChildren(...highlight(code.value).map(({ text, cls }) => {
    if (!cls) return document.createTextNode(text);
    const el = document.createElement("span");
    el.className = cls;
    el.textContent = text;
    return el;
  }), "\n");
  if (lines.childElementCount !== code.value.split("\n").length) drawLines();
  sync();
  clearTimeout(timer);
  timer = window.setTimeout(() => {
    inspect();
    try { localStorage.setItem(DRAFT, code.value); } catch { /* 無痕模式可能不能存 */ }
  }, 250);
}

const here = $("here");
let hereTop = 0;
/** 標出正在執行的那一行，並捲到看得見的地方 */
function showLine(line: number | null): void {
  here.hidden = line === null;
  if (line === null) return;
  const height = parseFloat(getComputedStyle(code).lineHeight);
  hereTop = (line - 1) * height;
  if (hereTop < code.scrollTop || hereTop + height * 3 > code.scrollTop + code.clientHeight) {
    code.scrollTop = Math.max(0, hereTop - code.clientHeight / 3);
  }
  sync();
}

function sync(): void {
  paint.scrollTop = lines.scrollTop = code.scrollTop;
  paint.scrollLeft = code.scrollLeft;
  here.style.transform = `translateY(${hereTop - code.scrollTop}px)`;
}

code.addEventListener("input", () => { refresh(); closePlayer("程式改過了，請重新開始。"); });
code.addEventListener("scroll", sync);
check.addEventListener("click", () => goTo(problem));

let escaped = false;
code.addEventListener("keydown", (e) => {
  if (e.isComposing) return; // 注音、倉頡選字時不要攔截
  if (e.key === "Escape") { escaped = true; return; }
  // 按 Esc 之後的 Tab 用來離開編輯器，鍵盤使用者才不會被困住
  if (e.key === "Tab" && !escaped && !e.shiftKey) {
    e.preventDefault();
    insert("    ");
  } else if (e.key === "Enter" && !e.metaKey && !e.ctrlKey) {
    e.preventDefault();
    const before = code.value.slice(code.value.lastIndexOf("\n", code.selectionStart - 1) + 1, code.selectionStart);
    const indent = /^[ \t\u3000]*/.exec(before)![0];
    insert("\n" + indent + (/[{｛]\s*$/.test(before) ? "    " : ""));
  } else if ((e.key === "}" || e.key === "｝") && code.selectionStart === code.selectionEnd) {
    const at = code.selectionStart;
    const start = code.value.lastIndexOf("\n", at - 1) + 1;
    if (/^ {4,}$/.test(code.value.slice(start, at))) {
      e.preventDefault();
      code.setSelectionRange(at - 4, at);
      insert(e.key);
    }
  }
  if (e.key !== "Shift") escaped = false;
});

// ── 執行 ────────────────────────────────────────────────

let worker: Worker | null = null;

function finish(message: string): void {
  worker?.terminate();
  worker = null;
  run.textContent = "執行程式";
  status.textContent = message;
}

/** 把圖形縮放到剛好放進畫布 */
function paintShapes(canvas: HTMLCanvasElement, shapes: Shape[], frame = bounds(shapes)): void {
  const scale = window.devicePixelRatio || 1;
  canvas.width = canvas.clientWidth * scale;
  canvas.height = canvas.clientHeight * scale;
  const c = canvas.getContext("2d")!;
  const zoom = Math.min(canvas.width / (frame.right - frame.left), canvas.height / (frame.top - frame.bottom));
  c.fillStyle = "#fbfcfc";
  c.fillRect(0, 0, canvas.width, canvas.height);
  c.translate(canvas.width / 2 - ((frame.left + frame.right) / 2) * zoom, canvas.height / 2 + ((frame.top + frame.bottom) / 2) * zoom);
  c.scale(zoom, zoom);
  c.lineCap = c.lineJoin = "round";
  for (const s of shapes) {
    c.fillStyle = c.strokeStyle = s.color;
    if (s.type === "text") {
      c.font = `${s.size}px "PingFang TC", "Noto Sans TC", sans-serif`;
      c.fillText(s.text, s.at[0], -s.at[1]);
      continue;
    }
    c.beginPath();
    for (const [x, y] of s.points) c.lineTo(x, -y);
    if (s.type === "fill") c.fill();
    else { c.lineWidth = s.width; c.stroke(); }
  }
}

const drawing = $("drawing");
const canvas = $<HTMLCanvasElement>("canvas");
let shapes: Shape[] = [];
let queued = false;
function redraw(): void {
  if (queued) return;
  queued = true;
  requestAnimationFrame(() => {
    queued = false;
    drawing.hidden = !shapes.length;
    if (shapes.length && !output.hidden) paintShapes(canvas, shapes);
  });
}
window.addEventListener("resize", () => {
  redraw();
  if (steps.length) showStep(Number(seek.value));
});
$("save").addEventListener("click", () => canvas.toBlob((blob) => {
  if (!blob) return;
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "墨語.png";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}));

// 這次執行已經回答過的輸入；逐步執行同一份程式時會沿用
let session: { source: string; inputs: string[]; replay: number[] } = { source: "", inputs: [], replay: [] };
const ask = $<HTMLFormElement>("ask");
const answer = $<HTMLInputElement>("answer");
ask.addEventListener("submit", (e) => {
  e.preventDefault();
  session.inputs.push(answer.value);
  answer.value = "";
  play();
});

function launch(job: Job, receive: (m: Message) => void, broken: (message: string) => void): void {
  worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
  worker.onerror = () => broken("執行環境載入失敗，請重新整理頁面。");
  worker.onmessage = (e: MessageEvent<Message>) => receive(e.data);
  worker.postMessage(job);
  run.textContent = "停止執行";
}

function start(): void {
  session = { source: code.value, inputs: [], replay: [] };
  closePlayer();
  select("output");
  text.textContent = "";
  shapes = [];
  redraw();
  play();
}

function play(): void {
  worker?.terminate();
  ask.hidden = error.hidden = jump.hidden = true;
  // 重跑時先留著舊畫面，等新的結果來了再換掉，才不會閃一下
  let stale = true;
  const fresh = () => {
    if (!stale) return;
    stale = false;
    text.textContent = "";
    shapes = [];
  };
  status.textContent = "執行中……";
  launch({ ...session, trace: false }, (data) => {
    if (data.type !== "limit") fresh();
    switch (data.type) {
      case "shapes":
        shapes.push(...data.shapes);
        return redraw();
      case "input":
        session.replay = data.replay;
        finish("");
        $("question").textContent = data.prompt || "請輸入：";
        ask.hidden = false;
        answer.focus();
        output.scrollTop = output.scrollHeight;
        return;
      case "output": {
        const follow = output.scrollTop + output.clientHeight >= output.scrollHeight - 8;
        text.append(data.text);
        if (follow) output.scrollTop = output.scrollHeight;
        return;
      }
      case "limit": return finish("輸出太多，已經自動停止。");
      case "error":
        error.textContent = data.text;
        error.hidden = false;
        jump.hidden = data.pos < 0;
        jump.onclick = () => goTo(Math.min(data.pos, code.value.length));
        redraw();
        return finish("程式因為錯誤而停止。");
      case "done": {
        if (data.value !== null) text.append(`${data.value}\n`);
        const time = data.ms < 1 ? "不到 1 毫秒" : `${Math.round(data.ms)} 毫秒`;
        redraw();
        return finish(text.textContent || shapes.length ? `執行完成，花了 ${time}。` : "執行完成，沒有輸出。用「印出(……)」顯示結果。");
      }
    }
  }, finish);
}

// ── 逐步執行 ────────────────────────────────────────────

const player = $("player");
const seek = $<HTMLInputElement>("seek");
const back = $<HTMLButtonElement>("back");
const forward = $<HTMLButtonElement>("forward");
let steps: TraceStep[] = [];
let printed = "";
let drawn: Shape[] = [];
const sketch = $<HTMLCanvasElement>("sketch");
let ending = "";

const HINT = "一次執行一行，看變數怎麼改變。也可以往回看。";
function closePlayer(note = HINT): void {
  if (!steps.length) return;
  steps = [];
  player.hidden = true;
  $("record").hidden = false;
  $("step-note").textContent = note;
  showLine(null);
}

function trace(): void {
  worker?.terminate();
  closePlayer();
  $("step-note").textContent = "正在記錄每一步……";
  const stop = (message: string) => {
    finish(status.textContent ?? "");
    $("step-note").textContent = message;
  };
  const same = session.source === code.value;
  launch({ source: code.value, trace: true, inputs: same ? session.inputs : [], replay: same ? session.replay : [] }, (m) => {
    if (m.type === "error") return stop(m.text);
    if (m.type !== "trace") return;
    stop(m.error ?? HINT);
    if (!m.steps.length) return;
    ({ steps, output: printed, shapes: drawn } = m);
    sketch.hidden = !drawn.length;
    ending = m.error ?? (m.truncated ? `程式很長，只記錄了前 ${steps.length} 步。` : "這是最後一步。");
    $("record").hidden = true;
    player.hidden = false;
    seek.max = String(steps.length - 1);
    showStep(0);
    forward.focus();
  }, stop);
}

function showStep(i: number): void {
  const step = steps[i];
  if (!step) return;
  const last = i === steps.length - 1;
  seek.value = String(i);
  // 停用有焦點的按鈕會讓鍵盤使用者迷路，先把焦點移走
  if (last && document.activeElement === forward) back.focus();
  if (i === 0 && document.activeElement === back) forward.focus();
  back.disabled = i === 0;
  forward.disabled = last;
  $("step-note").textContent = `第 ${i + 1} 步，共 ${steps.length} 步。即將執行第 ${step.line} 行。${last ? ending : ""}`;
  $("calls").textContent = step.calls.length > 1 ? `在「${step.calls[0]!.name}」裡，由第 ${step.calls.slice(1).map((c) => c.line).join("、")} 行呼叫` : "在主程式裡";
  // 只有同一層呼叫才能比較，否則遞迴時每個值都像是剛改變
  const before = steps[i - 1];
  const same = before?.calls.length === step.calls.length;
  $("vars").replaceChildren(...step.groups.flatMap(({ title, variables }) => {
    const h = document.createElement("h2");
    h.textContent = title;
    const dl = document.createElement("dl");
    const old = new Map(before?.groups.find((g) => g.title === title)?.variables);
    for (const [name, value] of variables) {
      const dt = document.createElement("dt");
      dt.textContent = name;
      const dd = document.createElement("dd");
      dd.textContent = value;
      if ((same || title === "全域變數") && old.get(name) !== value) dd.className = "new";
      dl.append(dt, dd);
    }
    return [h, dl];
  }));
  // 範圍用整張圖計算，畫面才不會一直縮放
  if (drawn.length) paintShapes(sketch, drawn.slice(0, step.drawn), bounds(drawn));
  $("sofar").textContent = printed.slice(0, step.printed) || "還沒有輸出";
  showLine(step.line);
}

$("record").addEventListener("click", trace);
back.addEventListener("click", () => showStep(Number(seek.value) - 1));
forward.addEventListener("click", () => showStep(Number(seek.value) + 1));
seek.addEventListener("input", () => showStep(Number(seek.value)));

run.addEventListener("click", () => {
  if (!worker) return start();
  finish("已停止。");
  if (!steps.length) $("step-note").textContent = HINT;
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.isComposing) {
    e.preventDefault();
    start();
  }
});

// ── 分頁 ────────────────────────────────────────────────

const tabs = ["output", "steps", "bytecode", "guide"];
function select(name: string, focus = false): void {
  for (const t of tabs) {
    const tab = $(`tab-${t}`);
    const on = t === name;
    tab.setAttribute("aria-selected", String(on));
    tab.tabIndex = on ? 0 : -1;
    $(t).hidden = !on;
    if (on && focus) tab.focus();
  }
  if (name === "output") redraw();
}
tabs.forEach((t, i) => {
  $(`tab-${t}`).addEventListener("click", () => select(t));
  $(`tab-${t}`).addEventListener("keydown", (e) => {
    const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (step) select(tabs[(i + step + tabs.length) % tabs.length]!, true);
  });
});

for (const { title, note, code: sample } of GUIDE) {
  const lesson = document.createElement("section");
  lesson.className = "lesson";
  const h = document.createElement("h2");
  h.textContent = title;
  const p = document.createElement("p");
  p.textContent = note;
  const pre = document.createElement("pre");
  pre.textContent = sample;
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = `插入「${title}」範例`;
  button.onclick = () => insert(sample + "\n");
  lesson.append(h, p, pre, button);
  $("guide").append(lesson);
}

// ── 範例與分享 ──────────────────────────────────────────

const encode = (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const decode = (s: string) => new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(atob(s.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0)));

$("share").addEventListener("click", async () => {
  const button = $("share");
  const url = new URL(location.href);
  url.hash = `code=${encode(code.value)}`;
  try {
    await navigator.clipboard.writeText(url.href);
    button.textContent = "已複製";
  } catch {
    history.replaceState(null, "", url);
    button.textContent = "請複製網址列";
  }
  setTimeout(() => (button.textContent = "複製連結"), 2000);
});

function shared(): string | null {
  const match = /^#code=(.+)$/.exec(location.hash);
  if (!match) return null;
  try { return decode(match[1]!); } catch { return null; }
}

const list: { name: string; code: string }[] = await fetch("examples.json").then((r) => (r.ok ? r.json() : [])).catch(() => []);
for (const { name } of list) examples.add(new Option(name, name));
examples.addEventListener("change", () => {
  const found = list.find((x) => x.name === examples.value);
  if (!found) return;
  replaceAll(found.code);
  start();
});

let draft: string | null = null;
try { draft = localStorage.getItem(DRAFT); } catch { /* 無痕模式 */ }
const link = shared();
code.value = link ?? (draft?.trim() ? draft : list[0]?.code ?? "印出(「你好，世界」)\n");
examples.value = list.find((x) => x.code === code.value)?.name ?? "";
code.setSelectionRange(0, 0);
refresh();
// 別人分享的程式先讓使用者看過，再自己決定要不要執行
if (link === null) start();
else status.textContent = "這是別人分享的程式，看過之後再按「執行程式」。";
