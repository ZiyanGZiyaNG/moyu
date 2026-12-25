// VS Code 用 CommonJS 載入外掛，墨語本身是 ES 模組，所以在這裡轉接
exports.activate = async (context) => {
  const { activate } = await import("./out/editors/vscode/src/extension.js");
  return activate(context, require("vscode"));
};
