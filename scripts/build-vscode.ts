/** 建置 VS Code 外掛；加上 --package 會產生可安裝的 .vsix */
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { globals } from "../src/builtins.ts";
import { KEYWORDS } from "../src/lexer.ts";

const root = join(import.meta.dirname, "..");
const extension = join(root, "editors/vscode");
const out = join(extension, "out");
rmSync(out, { recursive: true, force: true });
mkdirSync(out);
execFileSync(process.execPath, [join(root, "node_modules/typescript/bin/tsc"), "-p", join(root, "tsconfig.vscode.json")], { stdio: "inherit" });

// 關鍵字與內建名稱直接取自語言本身，上色規則才不會和實作脫節
const VALUES = ["真", "假", "空"];
const OPERATORS = ["且", "或", "非", "等於", "不等於", "大於", "小於", "大於等於", "小於等於"];
const DECLARE = ["令", "定", "函式", "類別"];
const SELF = ["自己", "上層"];
const ID = "[\\p{L}_][\\p{L}\\p{N}\\p{M}_]*";
const words = (list: Iterable<string>) => `(?<![\\p{L}\\p{N}\\p{M}_])(?:${[...list].join("|")})(?![\\p{L}\\p{N}\\p{M}_])`;
const rest = [...KEYWORDS].filter((k) => ![...VALUES, ...DECLARE, ...SELF].includes(k));
const quoted = (name: string, begin: string, end: string, nested: boolean) => ({
  name: `string.quoted.${name}.moyu`, begin, end,
  patterns: [
    { name: "constant.character.escape.moyu", match: "\\\\." },
    {
      name: "meta.interpolation.moyu", begin: "\\{", end: "\\}", contentName: "meta.embedded.line.moyu",
      beginCaptures: { 0: { name: "punctuation.section.embedded.begin.moyu" } },
      endCaptures: { 0: { name: "punctuation.section.embedded.end.moyu" } },
      patterns: [{ include: "#braces" }, { include: "$self" }],
    },
    ...(nested ? [{ include: `#${name}` }] : []),
  ],
});
writeFileSync(join(out, "moyu.tmLanguage.json"), JSON.stringify({
  name: "墨語", scopeName: "source.moyu",
  patterns: [
    { name: "comment.line.moyu", match: "(?:[#＃]|//|／／).*$" },
    { include: "#corner" }, { include: "#double-corner" }, { include: "#plain" }, { include: "#curly" },
    { match: `(?<![\\p{L}\\p{N}\\p{M}_])(函式)\\s+(${ID})`, captures: { 1: { name: "storage.type.function.moyu" }, 2: { name: "entity.name.function.moyu" } } },
    {
      match: `(?<![\\p{L}\\p{N}\\p{M}_])(類別)\\s+(${ID})(?:\\s+(繼承)\\s+(${ID}))?`,
      captures: { 1: { name: "storage.type.class.moyu" }, 2: { name: "entity.name.type.class.moyu" }, 3: { name: "storage.modifier.moyu" }, 4: { name: "entity.other.inherited-class.moyu" } },
    },
    { name: "constant.language.moyu", match: words(VALUES) },
    { name: "variable.language.moyu", match: words(SELF) },
    { name: "storage.type.moyu", match: words(DECLARE) },
    { name: "keyword.operator.word.moyu", match: words(OPERATORS) },
    { name: "keyword.control.moyu", match: words(rest) },
    { name: "keyword.control.moyu", match: "(?<=[0-9０-９])[到次]" },
    { name: "constant.numeric.moyu", match: "(?:(?<![\\p{L}_])|(?<=[0-9０-９]到))[0-9０-９][0-9０-９_＿]*(?:[.．][0-9０-９_＿]+)?" },
    { name: "support.function.moyu", match: `(?<![.．])${words(globals({ print() {} }).keys())}` },
    { name: "entity.name.function.moyu", match: `${ID}(?=[(（])` },
    { name: "keyword.operator.moyu", match: "=>|→|\\|>|\\?\\?|\\.\\.\\.|……|[-+*/%=<>!?×÷≠≤≥＋－＊／％＝＜＞！？]+" },
  ],
  repository: {
    corner: quoted("corner", "「", "」", true),
    "double-corner": quoted("double-corner", "『", "』", true),
    curly: quoted("curly", "“", "”", true),
    plain: quoted("plain", '"', '"', false),
    braces: { begin: "\\{", end: "\\}", patterns: [{ include: "#braces" }, { include: "$self" }] },
  },
}, null, 2));
console.log(`已建置到 ${out}`);

if (process.argv.includes("--package")) {
  cpSync(join(root, "LICENSE"), join(extension, "LICENSE"));
  const file = join(extension, "moyu.vsix");
  execFileSync("npx", ["--yes", "@vscode/vsce@3", "package", "--no-dependencies", "--allow-missing-repository", "--out", file], { cwd: extension, stdio: "inherit" });
}
