/**
 * Screen capture through Electron desktopCapturer, split out of
 * main.ts so portal cancellation handling is unit testable.
 *
 * On Linux Wayland, getSources goes through the xdg-desktop-portal
 * screen-share picker. Cancelling or dismissing that picker, or
 * sharing nothing, resolves with no usable sources in some Electron
 * versions and rejects with a cancellation message in others. Both
 * map to one clear user-facing message instead of a raw Chromium
 * dbus error or a generic capture failure. Portal consent is never
 * bypassed and capture is never retried automatically.
 */
export const SCREENSHOT_CANCELLED_MESSAGE =
  "Screenshot cancelled: no screen was shared in the system " +
  "picker. Try again and approve the screen share prompt to " +
  "capture your screen.";

export interface CaptureThumbnail {
  isEmpty(): boolean;
  getSize(): { width: number; height: number };
  toJPEG(quality: number): { toString(encoding: "base64"): string };
}

export interface CaptureSource {
  name: string;
  display_id: string;
  thumbnail: CaptureThumbnail;
}

export interface CaptureDisplay {
  id: number | string;
  size: { width: number; height: number };
  bounds?: { x: number; y: number; width: number; height: number };
  scaleFactor?: number;
  rotation?: number;
}

export interface CapturedScreen {
  label: string;
  dataUrl: string;
  width: number;
  height: number;
  displayId?: string;
  isPrimary?: boolean;
  scaleFactor?: number;
  logicalWidth?: number;
  logicalHeight?: number;
  logicalX?: number;
  logicalY?: number;
  layoutFingerprint: string;
}

/**
 * Fingerprint of the whole display layout (issue #216 slice 3).
 * Byte-identical copy of layoutFingerprintFor in
 * shared/contracts/computerControl.ts: the desktop Node test runner
 * cannot resolve the shared runtime graph, so both sides pin the
 * same algorithm and test vector. Keep in sync.
 */
export function displayLayoutFingerprint(
  displays: readonly CaptureDisplay[],
): string {
  const canonical = displays
    .map((d) => ({
      displayId: String(d.id),
      logicalX: d.bounds?.x ?? 0,
      logicalY: d.bounds?.y ?? 0,
      logicalWidth: d.bounds?.width ?? d.size.width,
      logicalHeight: d.bounds?.height ?? d.size.height,
      scaleFactor: d.scaleFactor ?? 1,
      rotation: d.rotation ?? 0,
    }))
    .sort((a, b) => a.displayId.localeCompare(b.displayId))
    .map(
      (d) =>
        `${d.displayId}:${d.logicalX},${d.logicalY},${d.logicalWidth}x${d.logicalHeight}@${d.scaleFactor}r${d.rotation}`,
    )
    .join("|");
  let hash = 0xcbf29ce484222325n;
  for (let i = 0; i < canonical.length; i++) {
    hash ^= BigInt(canonical.charCodeAt(i));
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, "0");
}

const CANCELLED = /\b(cancelled|canceled|cancel|dismissed)\b|denied by user/i;

export function isScreenshotCancelled(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.message === SCREENSHOT_CANCELLED_MESSAGE ||
      CANCELLED.test(error.message))
  );
}

export async function captureScreens(deps: {
  getSources: (options: {
    types: ["screen"];
    thumbnailSize: { width: number; height: number };
  }) => Promise<CaptureSource[]>;
  displays: CaptureDisplay[];
  primaryDisplayId: string;
  maxSide: number;
  platform: string;
}): Promise<CapturedScreen[]> {
  const side = Math.min(
    deps.maxSide,
    Math.max(
      ...deps.displays.map((d) => Math.max(d.size.width, d.size.height)),
      1,
    ),
  );
  let sources: CaptureSource[];
  try {
    sources = await deps.getSources({
      types: ["screen"],
      thumbnailSize: { width: side, height: side },
    });
  } catch (error) {
    if (isScreenshotCancelled(error)) {
      throw new Error(SCREENSHOT_CANCELLED_MESSAGE);
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Screen capture failed: ${detail}`);
  }
  const usable = sources.filter((source) => !source.thumbnail.isEmpty());
  if (!usable.length) {
    // Empty on Linux is the portal picker being cancelled or
    // sharing nothing. Elsewhere it is a plain capture failure.
    throw new Error(
      deps.platform === "linux"
        ? SCREENSHOT_CANCELLED_MESSAGE
        : "Screen capture returned no screens. Check display " +
            "permissions and try again.",
    );
  }
  const layoutFingerprint = displayLayoutFingerprint(deps.displays);
  return usable.map((source) => {
    const { width, height } = source.thumbnail.getSize();
    const jpeg = source.thumbnail.toJPEG(80).toString("base64");
    const display = deps.displays.find(
      (d) => String(d.id) === source.display_id,
    );
    return {
      label:
        source.display_id === deps.primaryDisplayId
          ? `${source.name} (primary)`
          : source.name,
      dataUrl: `data:image/jpeg;base64,${jpeg}`,
      width,
      height,
      ...(source.display_id ? { displayId: source.display_id } : {}),
      isPrimary: source.display_id === deps.primaryDisplayId,
      // Geometry only when the source matches a known display. A
      // Wayland portal source may not match: scale and logical size
      // stay absent rather than guessed, and computer control
      // rejects such geometry as stale (design section 8).
      ...(display
        ? {
            scaleFactor: display.scaleFactor ?? 1,
            logicalWidth: display.bounds?.width ?? display.size.width,
            logicalHeight: display.bounds?.height ?? display.size.height,
            logicalX: display.bounds?.x ?? 0,
            logicalY: display.bounds?.y ?? 0,
          }
        : {}),
      layoutFingerprint,
    };
  });
}
