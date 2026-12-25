// Computer control indicator (issue #216, design section 9).
//
// Main-process-owned, always-on-top, click-through banner on every
// display while a lease is active. Text, not color only. It must not
// steal focus: focusable false, shown inactive, mouse events ignored.
// Where the platform supports content protection the banner is excluded
// from screenshots; otherwise the chat banner still names the stop
// shortcut so the user can always take back control.

import { BrowserWindow, screen } from "electron";

import type { ComputerControlPublicState } from "@continuedev/shared/contracts/computerControl";

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function indicatorHtml(state: ComputerControlPublicState): string {
  const remainingMinutes = Math.max(
    0,
    Math.ceil((state.lease?.remainingMs ?? 0) / 60000),
  );
  const text =
    `Agent controlling mouse and keyboard. ` +
    `${remainingMinutes} min left. Stop: ${state.stopShortcut}`;
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    html,body{margin:0;padding:0;background:transparent;overflow:hidden}
    .banner{font:600 14px system-ui,sans-serif;color:#fff;background:#b91c1c;
      border:2px solid #fff;border-radius:10px;padding:8px 16px;text-align:center;
      box-shadow:0 4px 24px rgba(0,0,0,.45);white-space:nowrap}
  </style></head><body><div class="banner" role="alert">${escapeHtml(text)}</div></body></html>`;
}

export class ComputerControlIndicator {
  private windows: BrowserWindow[] = [];
  private html = "";

  show(state: ComputerControlPublicState): void {
    this.hide();
    const html = indicatorHtml(state);
    this.html = html;
    for (const display of screen.getAllDisplays()) {
      const width = Math.min(720, Math.max(320, display.workArea.width - 32));
      const win = new BrowserWindow({
        x:
          display.workArea.x + Math.round((display.workArea.width - width) / 2),
        y: display.workArea.y + 12,
        width,
        height: 52,
        frame: false,
        transparent: true,
        alwaysOnTop: true,
        focusable: false,
        skipTaskbar: true,
        resizable: false,
        movable: false,
        hasShadow: false,
        webPreferences: { sandbox: true, contextIsolation: true },
      });
      win.setIgnoreMouseEvents(true);
      win.setAlwaysOnTop(true, "screen-saver");
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
      try {
        win.setContentProtection(true);
      } catch {
        // Exclusion is best effort; the banner text still tells the
        // user how to stop, and screenshots may show the banner.
      }
      void win.loadURL(
        `data:text/html;charset=utf-8,${encodeURIComponent(html)}`,
      );
      win.showInactive();
      this.windows.push(win);
    }
  }

  update(state: ComputerControlPublicState): void {
    if (this.windows.length === 0) {
      return;
    }
    const html = indicatorHtml(state);
    if (html === this.html) return;
    this.html = html;
    for (const win of this.windows) {
      if (!win.isDestroyed()) {
        void win.loadURL(
          `data:text/html;charset=utf-8,${encodeURIComponent(html)}`,
        );
      }
    }
  }

  hide(): void {
    for (const win of this.windows) {
      if (!win.isDestroyed()) {
        win.destroy();
      }
    }
    this.windows = [];
  }

  get visible(): boolean {
    return this.windows.some((win) => !win.isDestroyed() && win.isVisible());
  }
}
