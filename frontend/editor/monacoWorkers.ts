export function workerFileForLabel(label: string): string {
  switch (label) {
    case "json":
      return "json.worker.js";
    case "css":
    case "scss":
    case "less":
      return "css.worker.js";
    case "html":
    case "handlebars":
    case "razor":
      return "html.worker.js";
    case "typescript":
    case "javascript":
      return "ts.worker.js";
    default:
      return "editor.worker.js";
  }
}
