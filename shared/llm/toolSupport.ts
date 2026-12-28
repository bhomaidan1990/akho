import { ModelDescription } from "..";

/**
 * Native tool support comes only from resolved capability metadata:
 * user override, then server metadata, then catalog metadata, merged
 * into `capabilities` by the backend. Unknown fails closed. A model
 * name is never evidence of tool support.
 */
export function modelSupportsNativeTools(
  modelDescription: ModelDescription,
): boolean {
  return modelDescription.capabilities?.tools ?? false;
}

/**
 * Whether the multi-edit tool may be offered. This is capability
 * metadata (user override, server metadata, or catalog metadata),
 * never a model-name preference.
 */
export function modelSupportsMultiEdit(
  modelDescription: ModelDescription | null | undefined,
): boolean {
  return modelDescription?.capabilities?.multiEdit ?? false;
}
