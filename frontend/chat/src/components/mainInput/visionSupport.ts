import { ModelDescription } from "@continuedev/shared";
import {
  modelSupportsImages,
  modelVisionSupport,
  visionLimitationMessage,
} from "@continuedev/shared/llm/modelCapabilities";

export function modelSeesImages(
  model: ModelDescription | null | undefined,
): boolean {
  return (
    !!model &&
    modelSupportsImages(
      model.provider,
      model.model,
      model.title,
      model.capabilities,
    )
  );
}

export function imageDescriptionModel(
  chatModels: ModelDescription[],
  title: string | undefined,
): ModelDescription | undefined {
  return title ? chatModels.find((model) => model.title === title) : undefined;
}

export function canAttachImages(
  chatModel: ModelDescription | null | undefined,
  describer: ModelDescription | null | undefined,
): boolean {
  return modelSeesImages(chatModel) || modelSeesImages(describer);
}

export function visionNotice(
  chatModel: ModelDescription | null | undefined,
  describer: ModelDescription | null | undefined,
): string | null {
  if (!chatModel || modelSeesImages(chatModel)) {
    return null;
  }
  if (modelSeesImages(describer)) {
    return `This model cannot see images directly. Attached photos, screenshots and image tools are described for it by ${describer?.title ?? "the selected image description model"}.`;
  }
  return visionLimitationMessage(
    modelVisionSupport(
      chatModel.provider,
      chatModel.model,
      chatModel.title,
      chatModel.capabilities,
    ),
  );
}

export function isImageFile(file: Pick<File, "type" | "name">): boolean {
  return (
    file.type.startsWith("image/") ||
    /\.(png|jpe?g|gif|webp|svg|bmp|heic|tiff?)$/i.test(file.name)
  );
}

export function shouldRejectImageFile(
  file: Pick<File, "type" | "name">,
  supportsImages: boolean,
): boolean {
  return !supportsImages && isImageFile(file);
}
