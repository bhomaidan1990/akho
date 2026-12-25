export interface SendableWebContents {
  isDestroyed(): boolean;
  send(channel: string, ...args: unknown[]): void;
}
const DISPOSED = /disposed|destroyed|WebFrameMain|Object has been destroyed/i;
/** Send to a renderer that may be closing or reloading. Shutdown races
 * drop silently with a debug log; genuine failures while alive log cause. */
export function safeSend(
  contents: SendableWebContents | undefined | null,
  channel: string,
  ...args: unknown[]
): boolean {
  if (!contents || contents.isDestroyed()) {
    console.debug(`[safeSend] dropped ${channel}: renderer destroyed`);
    return false;
  }
  try {
    contents.send(channel, ...args);
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (DISPOSED.test(message)) {
      console.debug(`[safeSend] dropped ${channel}: ${message}`);
    } else {
      console.error(`[safeSend] failed ${channel}: ${message}`);
    }
    return false;
  }
}
