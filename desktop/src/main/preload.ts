import { contextBridge, ipcRenderer } from "electron";

const hostInfo = ipcRenderer.sendSync("host-info");

localStorage.setItem("hasDismissedOnboardingCard", "true");
localStorage.setItem("onboardingStatus", '"Completed"');
localStorage.setItem("extensionVersion", JSON.stringify(hostInfo.version));

contextBridge.exposeInMainWorld("vscode", {
  postMessage: (message: unknown) => ipcRenderer.send("to-host", message),
});
contextBridge.exposeInMainWorld("windowId", hostInfo.windowId);
contextBridge.exposeInMainWorld("vscMachineId", hostInfo.machineId);
contextBridge.exposeInMainWorld("workspacePaths", hostInfo.workspacePaths);
contextBridge.exposeInMainWorld("colorThemeName", "dark-plus");
contextBridge.exposeInMainWorld("isFullScreen", false);
contextBridge.exposeInMainWorld("isDesktopShell", true);
contextBridge.exposeInMainWorld("desktopShowLogs", () =>
  ipcRenderer.invoke("logs:show"),
);
contextBridge.exposeInMainWorld("desktopSshMachines", {
  list: () => ipcRenderer.invoke("sshMachines:list"),
  setConnected: (id: string, connected: boolean) =>
    ipcRenderer.invoke("sshMachines:setConnected", id, connected),
});

ipcRenderer.on("to-gui", (_event, message) => window.postMessage(message, "*"));
