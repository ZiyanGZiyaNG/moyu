import { Debugger, preview, snapLine, statementLines, variableGroups, type Step } from "./debugger.ts";
import { MoyuError, locate } from "./errors.ts";
import type { VM } from "./vm.ts";

const HELP = `  Enter 或 入   執行下一步，遇到函式就進去
  過            執行下一步，不進入函式
  出            執行到目前的函式結束
  續            執行到下一個中斷點
  點 <行>       設定或取消中斷點
  看 <運算式>   顯示運算式的值
  變            列出所有變數
  疊            列出呼叫過程
  離            結束程式`;

interface Setup { path: string; source: string; print: (text: string) => void; readLine: (prompt: string) => string | null }

/** 命令列的除錯介面 */
export function attachConsole(vm: VM, { path, source, print, readLine }: Setup): void {
  const lines = statementLines(source);
  const points = new Set<number>();
  let last = "入";

  const where = () => {
    const { pos, source: s } = vm.current;
    const { line, text } = locate(s.text, pos);
    const file = s.name === path ? "" : `${s.name.split(/[\\/]/).pop()} `;
    print(`→ ${file}${line} | ${text}`);
  };

  const wait = (reason: string): Step => {
    if (reason === "開始") print("逐步執行；輸入「?」看說明。");
    if (reason === "中斷點") print("停在中斷點：");
    where();
    for (;;) {
      const input = readLine("除錯> ");
      if (input === null) process.exit(0);
      const text = input.trim() || last;
      const [command = "", ...rest] = text.split(/\s+/);
      const argument = rest.join(" ");
      last = ["入", "過", "出"].includes(command) ? command : "入";
      switch (command) {
        case "入": return "步入";
        case "過": return "步過";
        case "出": return "步出";
        case "續": return "繼續";
        case "離": return process.exit(0);
        case "點": {
          const line = snapLine(lines, Number(argument));
          if (!/^\d+$/.test(argument) || line === null) { print("請給一個有程式的行號，例如：點 3"); break; }
          if (points.delete(line)) print(`取消第 ${line} 行的中斷點`);
          else { points.add(line); print(`中斷點在第 ${line} 行`); }
          debug.setBreakpoints(path, [...points].map((l) => ({ line: l })));
          break;
        }
        case "看":
          try {
            print(preview(vm.evaluate(argument), 2000));
          } catch (e) {
            if (!(e instanceof MoyuError)) throw e;
            print(e.message);
          }
          break;
        case "變":
          for (const { title, variables } of variableGroups(vm, 0, path)) {
            print(title);
            for (const [name, v] of variables) print(`  ${name} = ${preview(v)}`);
          }
          break;
        case "疊":
          for (const f of vm.inspect()) print(`  ${f.name}（第 ${locate(f.source.text, f.pos).line} 行）`);
          break;
        default: print(HELP);
      }
    }
  };
  const debug = new Debugger(vm, wait);
}
