#!/usr/bin/env node
import { readFileSync, readSync, realpathSync, writeSync } from "node:fs";
import { createInterface } from "node:readline";
import { MoyuError, formatError } from "./errors.ts";
import { attachConsole } from "./debug-console.ts";
import { disassemble } from "./disasm.ts";
import { nodeHost } from "./host-node.ts";
import { show } from "./values.ts";
import { VM } from "./vm.ts";

/** 同步讀一行；一次讀一個位元組，才不會吃掉下一次「輸入」的內容 */
function readLine(prompt: string): string | null {
  writeSync(1, prompt);
  const bytes: number[] = [];
  const buf = Buffer.alloc(1);
  for (;;) {
    let n: number;
    try {
      n = readSync(0, buf, 0, 1, null);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "EAGAIN") continue;
      if (code === "EOF") n = 0;
      else throw e;
    }
    if (n === 0 && bytes.length === 0) return null;
    if (n === 0 || buf[0] === 10) return Buffer.from(bytes).toString("utf8").replace(/\r$/, "");
    bytes.push(buf[0]!);
  }
}

const print = (text: string) => { writeSync(1, text + "\n"); };

const args = process.argv.slice(2);
const mode = args[0]?.startsWith("--") && args[0] !== "--help" ? args.shift() : "";
const file = args[0];
if (file === "-h" || file === "--help") {
  print("用法：moyu [選項] [檔案.墨]\n不給檔案就會進入互動模式。\n\n  --debug     逐步執行\n  --bytecode  只列出編譯結果，不執行");
} else if (mode && (!["--debug", "--bytecode"].includes(mode) || !file)) {
  console.error(file ? `不認識的選項：${mode}` : `${mode} 後面需要檔案`);
  process.exitCode = 2;
} else if (file) {
  let source: string;
  let path: string;
  try {
    path = realpathSync(file);
    source = readFileSync(file, "utf8");
  } catch {
    console.error(`讀不到檔案：${file}`);
    process.exit(2);
  }
  try {
    const vm = new VM({ ...nodeHost, print, input: readLine }, { debug: mode === "--debug" });
    if (mode === "--debug") attachConsole(vm, { path, source, print, readLine });
    if (mode === "--bytecode") print(disassemble(vm.compile(source, path), source));
    else vm.run(source, path);
  } catch (e) {
    if (!(e instanceof MoyuError)) throw e;
    console.error(formatError(source, e));
    process.exitCode = 1;
  }
} else {
  // 互動模式的 stdin 由 readline 管理，所以不提供「輸入」
  const vm = new VM({ ...nodeHost, print });
  const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: "墨語> " });
  let buffer = "";
  print("墨語 0.2　按 Ctrl+D 離開");
  rl.prompt();
  rl.on("line", (line) => {
    buffer += line + "\n";
    // 大括號還沒收完就繼續讀下一行；空白行可以強制送出
    const open = (buffer.match(/[{｛]/g) ?? []).length - (buffer.match(/[}｝]/g) ?? []).length;
    if (open > 0 && line.trim()) {
      rl.setPrompt("  ... ");
      rl.prompt();
      return;
    }
    try {
      const v = vm.run(buffer);
      if (v !== null) print(show(v, true));
    } catch (e) {
      if (!(e instanceof MoyuError)) throw e;
      print(formatError(buffer, e));
    }
    buffer = "";
    rl.setPrompt("墨語> ");
    rl.prompt();
  });
  rl.on("close", () => print(""));
}
