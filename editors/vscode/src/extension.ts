import type * as VS from "vscode";
import {
  analyze, builtinDoc, complete, declarationAt, documentation, format, rename, unused, wordEnd, type Analysis, type Suggestion,
} from "../../../src/analysis.ts";
import { DebugSession, type Message } from "./debug-session.ts";

export function activate(context: VS.ExtensionContext, vscode: typeof VS): void {
  const LANG = { language: "moyu" };
  const add = (...d: VS.Disposable[]) => context.subscriptions.push(...d);

  // ── 分析：每個版本的文件只算一次 ──────────────────────

  const cache = new Map<string, { version: number; analysis: Analysis; good: { text: string; analysis: Analysis } | null }>();
  const analysisOf = (doc: VS.TextDocument) => {
    const key = doc.uri.toString();
    const old = cache.get(key);
    if (old?.version === doc.version) return old;
    const text = doc.getText();
    const analysis = analyze(text);
    // 打到一半的程式常常無法分析，自動完成就沿用上一次成功的結果
    const good = analysis.decls.length || !old?.good ? { text, analysis } : old.good;
    const entry = { version: doc.version, analysis, good };
    cache.set(key, entry);
    return entry;
  };
  const wordRange = (doc: VS.TextDocument, pos: number) =>
    new vscode.Range(doc.positionAt(pos), doc.positionAt(wordEnd(doc.getText(), pos)));

  const problems = vscode.languages.createDiagnosticCollection("moyu");
  const check = (doc: VS.TextDocument) => {
    if (doc.languageId !== "moyu") return;
    const { analysis } = analysisOf(doc);
    const list = analysis.errors.map((e) => new vscode.Diagnostic(wordRange(doc, e.pos), e.message, vscode.DiagnosticSeverity.Error));
    for (const p of analysis.problems) list.push(new vscode.Diagnostic(wordRange(doc, p.pos), `執行時會出錯：${p.message}`, vscode.DiagnosticSeverity.Warning));
    if (!analysis.errors.length) {
      for (const d of unused(analysis)) {
        const hint = new vscode.Diagnostic(wordRange(doc, d.pos), `「${d.name}」沒有用到`, vscode.DiagnosticSeverity.Hint);
        hint.tags = [vscode.DiagnosticTag.Unnecessary];
        list.push(hint);
      }
    }
    for (const d of list) d.source = "墨語";
    problems.set(doc.uri, list);
  };
  const timers = new Map<string, NodeJS.Timeout>();
  vscode.workspace.textDocuments.forEach(check);
  add(
    problems,
    vscode.workspace.onDidOpenTextDocument(check),
    vscode.workspace.onDidChangeTextDocument(({ document }) => {
      const key = document.uri.toString();
      clearTimeout(timers.get(key));
      timers.set(key, setTimeout(() => { timers.delete(key); if (!document.isClosed) check(document); }, 200));
    }),
    vscode.workspace.onDidCloseTextDocument((doc) => {
      cache.delete(doc.uri.toString());
      problems.delete(doc.uri);
    }),
  );

  // ── 編輯功能 ──────────────────────────────────────────

  const K = vscode.CompletionItemKind;
  const ICONS: Record<Suggestion["kind"], VS.CompletionItemKind> = {
    變數: K.Variable, 常數: K.Constant, 函式: K.Function, 類別: K.Class, 參數: K.Variable, 模組: K.Module,
    方法: K.Method, 關鍵字: K.Keyword, 內建: K.Function, 欄位: K.Field,
  };
  const S = vscode.SymbolKind;
  const SYMBOLS: Partial<Record<Suggestion["kind"], VS.SymbolKind>> = {
    變數: S.Variable, 常數: S.Constant, 函式: S.Function, 類別: S.Class, 模組: S.Module, 方法: S.Method,
  };

  add(
    vscode.languages.registerCompletionItemProvider(LANG, {
      provideCompletionItems(doc, position) {
        const text = doc.getText();
        const pos = doc.offsetAt(position);
        const { good, analysis } = analysisOf(doc);
        return complete(good?.analysis ?? analysis, text, pos).map((s) => {
          const item = new vscode.CompletionItem(s.name, ICONS[s.kind]);
          item.detail = s.detail;
          return item;
        });
      },
    }, "."),
    vscode.languages.registerHoverProvider(LANG, {
      provideHover(doc, position) {
        const { analysis } = analysisOf(doc);
        const text = doc.getText();
        const decl = declarationAt(analysis, text, doc.offsetAt(position));
        const md = new vscode.MarkdownString();
        if (decl) {
          md.appendCodeblock(`${decl.kind} ${decl.signature || decl.name}`, "moyu");
          md.appendText(documentation(text, decl));
          return new vscode.Hover(md);
        }
        const range = doc.getWordRangeAtPosition(position);
        const doc_ = range && builtinDoc(doc.getText(range));
        // 「.」後面的是方法或欄位，不是同名的內建函式
        if (!doc_ || /[.．]\s*$/.test(text.slice(0, doc.offsetAt(range.start)))) return;
        md.appendText(doc_);
        return new vscode.Hover(md, range);
      },
    }),
    vscode.languages.registerDefinitionProvider(LANG, {
      provideDefinition(doc, position) {
        const decl = declarationAt(analysisOf(doc).analysis, doc.getText(), doc.offsetAt(position));
        return decl && new vscode.Location(doc.uri, wordRange(doc, decl.pos));
      },
    }),
    vscode.languages.registerReferenceProvider(LANG, {
      provideReferences(doc, position, { includeDeclaration }) {
        const decl = declarationAt(analysisOf(doc).analysis, doc.getText(), doc.offsetAt(position));
        return decl && [...(includeDeclaration ? [decl.pos] : []), ...decl.refs].map((p) => new vscode.Location(doc.uri, wordRange(doc, p)));
      },
    }),
    vscode.languages.registerRenameProvider(LANG, {
      provideRenameEdits(doc, position, name) {
        const edits = rename(analysisOf(doc).analysis, doc.getText(), doc.offsetAt(position), name);
        if (typeof edits === "string") throw new Error(edits);
        const out = new vscode.WorkspaceEdit();
        for (const e of edits) out.replace(doc.uri, new vscode.Range(doc.positionAt(e.start), doc.positionAt(e.end)), e.text);
        return out;
      },
    }),
    vscode.languages.registerDocumentSymbolProvider(LANG, {
      provideDocumentSymbols(doc) {
        return analysisOf(doc).analysis.decls.filter((d) => d.global || ["函式", "類別", "方法"].includes(d.kind)).map((d) => {
          const range = wordRange(doc, d.pos);
          return new vscode.DocumentSymbol(d.name, d.signature, SYMBOLS[d.kind] ?? S.Variable, doc.lineAt(range.start.line).range, range);
        });
      },
    }),
    vscode.languages.registerDocumentFormattingEditProvider(LANG, {
      provideDocumentFormattingEdits(doc, options) {
        const text = doc.getText();
        const newline = doc.eol === vscode.EndOfLine.CRLF ? "\r\n" : "\n";
        const result = format(text.replaceAll("\r\n", "\n"), options.insertSpaces ? " ".repeat(options.tabSize) : "\t").replaceAll("\n", newline);
        return result === text ? [] : [vscode.TextEdit.replace(new vscode.Range(doc.positionAt(0), doc.positionAt(text.length)), result)];
      },
    }),
  );

  // ── 執行與除錯 ────────────────────────────────────────

  /** 取得要執行的檔案；有修改就先存檔 */
  const target = async (uri?: VS.Uri): Promise<VS.Uri | null> => {
    const file = uri ?? vscode.window.activeTextEditor?.document.uri;
    const doc = file && vscode.workspace.textDocuments.find((d) => d.uri.toString() === file.toString());
    if (doc && (doc.isDirty || doc.isUntitled) && !(await doc.save())) return null;
    if (file?.scheme === "file") return file;
    void vscode.window.showWarningMessage("請先把墨語程式存成檔案再執行。");
    return null;
  };

  add(
    vscode.commands.registerCommand("moyu.run", async (uri?: VS.Uri) => {
      const file = await target(uri);
      if (!file) return;
      const folder = vscode.workspace.getWorkspaceFolder(file);
      // 借用 VS Code 內建的 Node，使用者不必另外安裝
      const cli = vscode.Uri.joinPath(context.extensionUri, "out", "src", "cli.js").fsPath;
      const task = new vscode.Task(
        { type: "moyu" }, folder ?? vscode.TaskScope.Global, "執行程式", "墨語",
        new vscode.ProcessExecution(process.execPath, [cli, file.fsPath], {
          cwd: folder?.uri.fsPath ?? vscode.Uri.joinPath(file, "..").fsPath,
          env: { ELECTRON_RUN_AS_NODE: "1" },
        }),
      );
      task.presentationOptions = { clear: true, focus: true };
      return vscode.tasks.executeTask(task);
    }),
    vscode.commands.registerCommand("moyu.debug", async (uri?: VS.Uri) => {
      const file = await target(uri);
      if (!file) return;
      // 沒有中斷點時停在第一行，否則程式會一下就跑完
      const stopOnEntry = !vscode.debug.breakpoints.some((b) => b.enabled && b instanceof vscode.SourceBreakpoint && /\.(墨|moyu)$/.test(b.location.uri.path));
      await vscode.debug.startDebugging(vscode.workspace.getWorkspaceFolder(file), {
        type: "moyu", request: "launch", name: "逐步除錯", program: file.fsPath, stopOnEntry,
      });
    }),
    vscode.debug.registerDebugConfigurationProvider("moyu", {
      resolveDebugConfiguration(_folder, config) {
        // 沒有 launch.json 直接按 F5
        if (!config.type && vscode.window.activeTextEditor?.document.languageId === "moyu") {
          return { type: "moyu", request: "launch", name: "執行目前的墨語檔案", program: "${file}" };
        }
        return config;
      },
    }),
    vscode.debug.registerDebugAdapterDescriptorFactory("moyu", {
      createDebugAdapterDescriptor() {
        const emitter = new vscode.EventEmitter<VS.DebugProtocolMessage>();
        const session = new DebugSession(
          (m) => emitter.fire(m as unknown as VS.DebugProtocolMessage),
          async (prompt) => (await vscode.window.showInputBox({ title: "程式需要輸入", prompt, ignoreFocusOut: true })) ?? null,
        );
        return new vscode.DebugAdapterInlineImplementation({
          onDidSendMessage: emitter.event,
          handleMessage: (m) => void session.handle(m as unknown as Message),
          dispose: () => { session.dispose(); emitter.dispose(); },
        });
      },
    }),
  );
}
