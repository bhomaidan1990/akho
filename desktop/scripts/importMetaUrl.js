// https://github.com/evanw/esbuild/issues/1492#issuecomment-893144483
// import.meta.url is a string. Consumers such as web-tree-sitter call
// string methods on it, and createRequire/new URL expect a string too,
// so export the href, not the URL object.
export var importMetaUrl = require("url").pathToFileURL(__filename).href;
