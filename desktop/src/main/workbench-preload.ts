import type { Desktop } from "@continuedev/shared/editor";
import { contextBridge, ipcRenderer } from "electron";

const on = (channel: string) => (handler: (value: any) => void) =>
  ipcRenderer.on(channel, (_event, value) => handler(value));

contextBridge.exposeInMainWorld("desktop", {
  info: () => ipcRenderer.invoke("workspace:info"),
  list: (dir: string) => ipcRenderer.invoke("fs:list", dir),
  searchWorkspace: (query: string, maxResults?: number) =>
    ipcRenderer.invoke("fs:search", query, maxResults),
  watchDirs: (dirs: string[]) => ipcRenderer.send("fs:watch", dirs),
  onFilesChanged: on("fs:changed"),
  read: (path: string) => ipcRenderer.invoke("fs:read", path),
  readImage: (path: string) => ipcRenderer.invoke("fs:readImage", path),
  readPdf: (path: string) => ipcRenderer.invoke("fs:readPdf", path),
  write: (path: string, content: string) =>
    ipcRenderer.invoke("fs:write", path, content),
  createFile: (path: string, content: string) =>
    ipcRenderer.invoke("fs:create", path, content),
  renameFile: (oldPath: string, newPath: string) =>
    ipcRenderer.invoke("fs:rename", oldPath, newPath),
  deleteFile: (path: string) => ipcRenderer.invoke("fs:delete", path),
  complete: (projectId, input) =>
    ipcRenderer.invoke("editor:complete", projectId, input),
  fileEdited: (projectId, edit) =>
    ipcRenderer.send("editor:edited", projectId, edit),
  layout: (rect) => ipcRenderer.send("layout", rect),
  setChatVisible: (visible: boolean) =>
    ipcRenderer.send("chat:visible", visible),
  tabChanged: (projectId, change, fileUri) =>
    ipcRenderer.send("editor:tabChanged", projectId, change, fileUri),
  sendToChat: (messageType: string, data: unknown) =>
    ipcRenderer.send("gui:send", messageType, data),
  settleDiff: (accept, settle) =>
    ipcRenderer.send("diff:settle", accept, settle),
  reviewDiff: (review) => ipcRenderer.send("diff:review", review),
  projects: () => ipcRenderer.invoke("projects:state"),
  activate: (id: string | null) => ipcRenderer.invoke("projects:activate", id),
  closeProject: (id: string) => ipcRenderer.invoke("projects:close", id),
  openFolder: () => ipcRenderer.invoke("projects:openDialog"),
  openRecent: (path: string) => ipcRenderer.invoke("projects:openRecent", path),
  recent: () => ipcRenderer.invoke("recent:list"),
  forgetRecent: (path: string) => ipcRenderer.invoke("recent:forget", path),
  ollamaStatus: (url?: string) => ipcRenderer.invoke("ollama:status", url),
  settings: () => ipcRenderer.invoke("settings:get"),
  setOllama: (url: string) => ipcRenderer.invoke("settings:setOllama", url),
  saveProvider: (provider: unknown) =>
    ipcRenderer.invoke("settings:saveProvider", provider),
  removeProvider: (id: string) =>
    ipcRenderer.invoke("settings:removeProvider", id),
  testProvider: (id: string) => ipcRenderer.invoke("settings:testProvider", id),
  setSshConnected: (id, connected) =>
    ipcRenderer.invoke("settings:ssh", id, connected),
  onSshStatus: on("ssh:status"),
  toggleTheme: () => ipcRenderer.invoke("theme:toggle"),
  readLogs: () => ipcRenderer.invoke("logs:read"),
  copyLogs: () => ipcRenderer.invoke("logs:copy"),
  saveLogs: () => ipcRenderer.invoke("logs:save"),
  listPlaintextSecrets: () => ipcRenderer.invoke("secrets:listPlaintext"),
  migratePlaintextSecret: (id: string) =>
    ipcRenderer.invoke("secrets:migratePlaintext", id),
  // Shell panel (3E): requests only; grants, env and
  // spawning are decided in main (ShellRunManager/processExecution).
  git: (request: unknown) => ipcRenderer.invoke("git:run", request),
  shellRunArgv: (request: unknown) =>
    ipcRenderer.invoke("shell:runArgv", request),
  shellRunRawShell: (request: unknown) =>
    ipcRenderer.invoke("shell:runRawShell", request),
  shellCancel: (runId: string) => ipcRenderer.invoke("shell:cancel", runId),
  onShellStarted: on("shell:started"),
  onProjects: on("projects"),
  onContextRequest: (handler) => {
    ipcRenderer.on("editor:context", (event, { projectId, query }) => {
      const [port] = event.ports;
      try {
        port.postMessage(handler(projectId, query));
      } finally {
        port.close();
      }
    });
  },
  onCommand: on("command"),
  onOpenFile: on("open-file"),
  onInsertText: on("insert-text"),
  onApplyState: on("apply-state"),
  onModelState: on("model-state"),
  onPlanState: on("plan-state"),
  lspRequest: (method: string, params: unknown) =>
    ipcRenderer.invoke("lsp:request", method, params),
  lspNotify: (method: string, params: unknown) =>
    ipcRenderer.invoke("lsp:notify", method, params),
  onLspDiagnostics: on("lsp:diagnostics"),
  platform: process.platform,
  popupMenu: (label: string, x: number, y: number) =>
    ipcRenderer.send("menu:popup", label, x, y),
} satisfies Desktop);
