import type { ModelCapability, ModelDescription } from "..";

export type ModelVisionSupport = "vision" | "no-vision" | "unknown";

export const VISION_LIMITATION_MESSAGE =
  "This model cannot see images. Photo, screenshot, and image tools are disabled. Switch to a vision model to use them.";

export const VISION_UNKNOWN_MESSAGE =
  "Vision support is unknown for this model, so photo, screenshot, and image tools are disabled. Switch to a vision model, or add image_input to this model capabilities in app settings if it supports images.";

export function visionLimitationMessage(support: ModelVisionSupport): string {
  return support === "unknown"
    ? VISION_UNKNOWN_MESSAGE
    : VISION_LIMITATION_MESSAGE;
}

/**
 * Capability resolution order is user override, then server metadata,
 * then catalog metadata. Callers merge those sources into
 * `capabilities` in that order before calling here. A model name or
 * title is never evidence of a capability: unknown fails closed.
 */
export function modelVisionSupport(
  _provider: string,
  _model: string,
  _title: string | undefined,
  capabilities: ModelCapability | undefined,
): ModelVisionSupport {
  if (capabilities?.uploadImage !== undefined) {
    return capabilities.uploadImage ? "vision" : "no-vision";
  }
  return "unknown";
}

export function modelSupportsImages(
  provider: string,
  model: string,
  title: string | undefined,
  capabilities: ModelCapability | undefined,
): boolean {
  return modelVisionSupport(provider, model, title, capabilities) === "vision";
}

export function modelSupportsReasoning(
  model: ModelDescription | null | undefined,
): boolean {
  if (!model) {
    return false;
  }
  if (model.completionOptions?.reasoning !== undefined) {
    return model.completionOptions.reasoning;
  }
  return model.capabilities?.reasoning ?? false;
}
