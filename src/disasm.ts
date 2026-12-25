import { locate } from "./errors.ts";
import { OPS } from "./opcodes.ts";
import { show, type Proto, type Value } from "./values.ts";

const isProto = (v: Value | Proto): v is Proto => typeof v === "object" && v !== null && "code" in v;

/** 把編譯結果印成看得懂的文字，包含所有內層函式 */
export function disassemble(proto: Proto, source: string): string {
  const out = [`── ${proto.name}（${proto.slots} 個參數）`];
  const inner: Proto[] = [];
  let lastLine = 0;
  for (let ip = 0; ip < proto.code.length;) {
    const [name, count] = OPS[proto.code[ip]!]!;
    const args = [...proto.code.slice(ip + 1, ip + 1 + count)];
    const { line } = locate(source, proto.positions[ip]!);
    let note = "";
    if (["常數", "取欄位", "設欄位", "存欄位", "呼叫方法", "建函式", "建類別", "取上層", "拆字典", "匯入", "取匯出"].includes(name)) {
      const c = proto.constants[args[0]!]!;
      if (isProto(c)) { inner.push(c); note = `  ; ${c.name}`; } else note = `  ; ${show(c, true)}`;
    }
    out.push(`${line === lastLine ? "    " : String(line).padStart(4)}  ${String(ip).padStart(4, "0")}  ${name}${args.length ? " " + args.join(" ") : ""}${note}`);
    lastLine = line;
    ip += 1 + count;
  }
  return [out.join("\n"), ...inner.map((p) => disassemble(p, source))].join("\n\n");
}
