import * as monaco from "monaco-editor/editor";

import { isLspLanguage, LSP_LANGUAGES } from "./monacoWorkers";

type Range = {
  start: { line: number; character: number };
  end: { line: number; character: number };
};
export const toMonacoRange = (range: Range) =>
  new monaco.Range(
    range.start.line + 1,
    range.start.character + 1,
    range.end.line + 1,
    range.end.character + 1,
  );
const position = (value: monaco.Position) => ({
  line: value.lineNumber - 1,
  character: value.column - 1,
});
const textDocument = (model: monaco.editor.ITextModel) => ({
  uri: model.uri.toString(),
});

export interface LspTransport {
  request(method: string, params: unknown): Promise<any>;
  notify(method: string, params: unknown): Promise<void>;
  onDiagnostics(
    handler: (value: { uri: string; diagnostics: any[] }) => void,
  ): void;
}

export function registerLsp(monacoApi: typeof monaco, transport: LspTransport) {
  const selector = LSP_LANGUAGES.map((language) => ({
    language,
    scheme: "file",
  }));
  const versions = new Map<string, number>();
  const open = new Set<string>();
  const pendingSync = new Map<string, ReturnType<typeof setTimeout>>();
  const notify = (method: string, params: unknown) =>
    transport.notify(method, params).catch(() => undefined);
  const request = (method: string, params: unknown): Promise<any> => {
    flushSync();
    return request(method, params).catch(() => null);
  };
  const flushSync = () => {
    for (const [uri, timer] of pendingSync) {
      clearTimeout(timer);
      pendingSync.delete(uri);
      const model = monacoApi.editor
        .getModels()
        .find((candidate) => candidate.uri.toString() === uri);
      if (model && open.has(uri)) sendChange(model);
    }
  };
  const sendChange = (model: monaco.editor.ITextModel) => {
    const uri = model.uri.toString();
    const version = (versions.get(uri) ?? 0) + 1;
    versions.set(uri, version);
    void notify("textDocument/didChange", {
      textDocument: { uri, version },
      contentChanges: [{ text: model.getValue() }],
    });
  };

  const sync = (model: monaco.editor.ITextModel) => {
    if (!isLspLanguage(model.getLanguageId()) || model.uri.scheme !== "file")
      return;
    const uri = model.uri.toString();
    if (!open.has(uri)) {
      open.add(uri);
      versions.set(uri, 1);
      void notify("textDocument/didOpen", {
        textDocument: {
          uri,
          languageId: model.getLanguageId(),
          version: 1,
          text: model.getValue(),
        },
      });
    } else if (!pendingSync.has(uri)) {
      pendingSync.set(
        uri,
        setTimeout(() => {
          pendingSync.delete(uri);
          if (open.has(uri) && !model.isDisposed()) sendChange(model);
        }, 200),
      );
    }
  };
  for (const model of monacoApi.editor.getModels()) sync(model);
  const disposables = [
    monacoApi.editor.onDidCreateModel((model) => {
      sync(model);
      disposables.push(model.onDidChangeContent(() => sync(model)));
    }),
    monacoApi.editor.onWillDisposeModel((model) => {
      const uri = model.uri.toString();
      const timer = pendingSync.get(uri);
      if (timer) clearTimeout(timer);
      pendingSync.delete(uri);
      if (!open.delete(uri)) return;
      versions.delete(uri);
      void notify("textDocument/didClose", {
        textDocument: { uri },
      });
    }),
  ];
  for (const model of monacoApi.editor.getModels()) {
    disposables.push(model.onDidChangeContent(() => sync(model)));
  }

  transport.onDiagnostics(({ uri, diagnostics }) => {
    const model = monacoApi.editor
      .getModels()
      .find((candidate) => candidate.uri.toString() === uri);
    if (!model) return;
    monacoApi.editor.setModelMarkers(
      model,
      "lsp",
      diagnostics.map((diagnostic) => ({
        severity:
          diagnostic.severity === 1
            ? monacoApi.MarkerSeverity.Error
            : diagnostic.severity === 2
              ? monacoApi.MarkerSeverity.Warning
              : diagnostic.severity === 3
                ? monacoApi.MarkerSeverity.Info
                : monacoApi.MarkerSeverity.Hint,
        message: diagnostic.message,
        source: diagnostic.source,
        code: diagnostic.code?.toString(),
        ...rangeFields(diagnostic.range),
      })),
    );
  });

  const locations = (result: any): monaco.languages.Location[] =>
    (Array.isArray(result) ? result : result ? [result] : []).map((item) => ({
      uri: monacoApi.Uri.parse(item.targetUri ?? item.uri),
      range: toMonacoRange(item.targetSelectionRange ?? item.range),
    }));
  const edits = (result: any): monaco.languages.WorkspaceEdit => ({
    edits: [
      ...Object.entries(result?.changes ?? {}).flatMap(([uri, changes]: any) =>
        changes.map((change: any) => ({
          resource: monacoApi.Uri.parse(uri),
          textEdit: {
            range: toMonacoRange(change.range),
            text: change.newText,
          },
          versionId: undefined,
        })),
      ),
      ...(result?.documentChanges ?? []).flatMap((change: any) =>
        (change.edits ?? []).map((edit: any) => ({
          resource: monacoApi.Uri.parse(change.textDocument.uri),
          textEdit: {
            range: toMonacoRange(edit.range),
            text: edit.newText,
          },
          versionId: undefined,
        })),
      ),
    ],
  });

  disposables.push(
    monacoApi.languages.registerHoverProvider(selector, {
      async provideHover(model, pos) {
        const result = await request("textDocument/hover", {
          textDocument: textDocument(model),
          position: position(pos),
        });
        if (!result?.contents) return null;
        const value =
          typeof result.contents === "string"
            ? result.contents
            : Array.isArray(result.contents)
              ? result.contents
                  .map((item: any) => item.value ?? item)
                  .join("\n\n")
              : result.contents.value;
        return {
          contents: [{ value }],
          range: result.range ? toMonacoRange(result.range) : undefined,
        };
      },
    }),
    monacoApi.languages.registerDefinitionProvider(selector, {
      provideDefinition: async (model, pos) =>
        locations(
          await request("textDocument/definition", {
            textDocument: textDocument(model),
            position: position(pos),
          }),
        ),
    }),
    monacoApi.languages.registerReferenceProvider(selector, {
      provideReferences: async (model, pos, context) =>
        locations(
          await request("textDocument/references", {
            textDocument: textDocument(model),
            position: position(pos),
            context: { includeDeclaration: context.includeDeclaration },
          }),
        ),
    }),
    monacoApi.languages.registerRenameProvider(selector, {
      async provideRenameEdits(model, pos, newName) {
        return edits(
          await request("textDocument/rename", {
            textDocument: textDocument(model),
            position: position(pos),
            newName,
          }),
        );
      },
      async resolveRenameLocation(model, pos) {
        const result = await request("textDocument/prepareRename", {
          textDocument: textDocument(model),
          position: position(pos),
        });
        const range = result?.range ?? result;
        if (!range) throw new Error("This element cannot be renamed");
        return {
          range: toMonacoRange(range),
          text:
            result.placeholder ?? model.getValueInRange(toMonacoRange(range)),
        };
      },
    }),
    monacoApi.languages.registerCodeActionProvider(selector, {
      async provideCodeActions(model, range, context) {
        const result =
          (await request("textDocument/codeAction", {
            textDocument: textDocument(model),
            range: {
              start: position(
                new monacoApi.Position(
                  range.startLineNumber,
                  range.startColumn,
                ),
              ),
              end: position(
                new monacoApi.Position(range.endLineNumber, range.endColumn),
              ),
            },
            context: {
              diagnostics: context.markers.map((marker) => ({
                range: {
                  start: {
                    line: marker.startLineNumber - 1,
                    character: marker.startColumn - 1,
                  },
                  end: {
                    line: marker.endLineNumber - 1,
                    character: marker.endColumn - 1,
                  },
                },
                severity:
                  marker.severity === monacoApi.MarkerSeverity.Error ? 1 : 2,
                message: marker.message,
                source: marker.source,
                code: marker.code,
              })),
            },
          })) ?? [];
        return {
          actions: result
            .filter((action: any) => action.edit)
            .map((action: any) => ({
              title: action.title,
              kind: action.kind,
              diagnostics: context.markers,
              edit: action.edit ? edits(action.edit) : undefined,
              command: action.command
                ? {
                    id: action.command.command,
                    title: action.command.title,
                    arguments: action.command.arguments,
                  }
                : undefined,
            })),
          dispose() {},
        };
      },
    }),
    monacoApi.languages.registerDocumentFormattingEditProvider(selector, {
      async provideDocumentFormattingEdits(model, options) {
        const result =
          (await request("textDocument/formatting", {
            textDocument: textDocument(model),
            options: {
              tabSize: options.tabSize,
              insertSpaces: options.insertSpaces,
            },
          })) ?? [];
        return result.map((edit: any) => ({
          range: toMonacoRange(edit.range),
          text: edit.newText,
        }));
      },
    }),
  );
  return { dispose: () => disposables.forEach((item) => item.dispose()) };
}

function rangeFields(range: Range) {
  return {
    startLineNumber: range.start.line + 1,
    startColumn: range.start.character + 1,
    endLineNumber: range.end.line + 1,
    endColumn: range.end.character + 1,
  };
}
