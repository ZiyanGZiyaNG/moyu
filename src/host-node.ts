import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { NativeError, type Host } from "./builtins.ts";

const REASONS: Record<string, string> = { ENOENT: "找不到檔案", EACCES: "沒有權限", EISDIR: "這是資料夾，不是檔案" };

function guard<T>(path: string, action: () => T): T {
  try {
    return action();
  } catch (e) {
    const reason = REASONS[(e as NodeJS.ErrnoException).code ?? ""] ?? "無法存取";
    throw new NativeError(`${reason}：${path}`);
  }
}

/** 命令列與 VS Code 共用：檔案讀寫與模組。模組路徑相對於寫「匯入」的那個檔案 */
export const nodeHost = {
  load(path: string, from: string) {
    const full = resolve(from ? dirname(from) : ".", path);
    const file = existsSync(full) ? full : `${full}.墨`;
    return guard(path, () => ({ name: realpathSync(file), text: readFileSync(file, "utf8") }));
  },
  files: {
    read: (p: string) => guard(p, () => readFileSync(p, "utf8")),
    write: (p: string, text: string) => guard(p, () => writeFileSync(p, text)),
    exists: existsSync,
  },
} satisfies Partial<Host>;
