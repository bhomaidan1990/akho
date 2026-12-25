import { ToolImpl } from ".";
import { canSeeImages, visionLimitationResult } from "./readImage";

export const takeScreenshotImpl: ToolImpl = async (_, extras) => {
  if (!canSeeImages(extras.config)) {
    return visionLimitationResult(extras.config, "No screenshot was captured.");
  }
  if (!extras.ide.captureScreenshot) {
    throw new Error("Screen capture is not available in this app.");
  }
  const screenshots = await extras.ide.captureScreenshot();
  if (!screenshots.length) {
    throw new Error(
      "The screen could not be captured. If a system screen share " +
        "prompt appeared, approve it and try again.",
    );
  }
  return screenshots.map((screenshot) => {
    const geometry =
      screenshot.displayId && screenshot.layoutFingerprint
        ? ` Geometry: displayId ${screenshot.displayId}, ` +
          `scaleFactor ${screenshot.scaleFactor ?? "unknown"}, ` +
          `logical ${screenshot.logicalWidth ?? "?"}x${screenshot.logicalHeight ?? "?"} ` +
          `at ${screenshot.logicalX ?? 0},${screenshot.logicalY ?? 0}, ` +
          `layoutFingerprint ${screenshot.layoutFingerprint}. ` +
          `Coordinates are screenshot pixels on this display.`
        : "";
    return {
      name: `Screenshot: ${screenshot.label}`,
      description: `${screenshot.width}x${screenshot.height}`,
      content: `Screenshot of ${screenshot.label}, one of ${screenshots.length} screens (${screenshot.width}x${screenshot.height}), is attached as an image.${geometry} You captured it with take_screenshot, and the app already displays it to the user in the chat. Describe what it shows; never write image links.`,
      imageUrl: screenshot.dataUrl,
    };
  });
};
