import { NEXT_EDIT_TEMPLATES } from "@continuedev/shared/llm/constants";
import { BaseNextEditModelProvider } from "./providers/BaseNextEditProvider.js";
import { InstinctProvider } from "./providers/InstinctNextEditProvider.js";
import { MercuryCoderProvider } from "./providers/MercuryCoderNextEditProvider.js";

export class NextEditProviderFactory {
  /**
   * The template identifier comes from capability metadata (user
   * override, server metadata, or catalog metadata). It is never
   * inferred from a model name. Unknown fails closed with a hint.
   */
  static createProvider(
    templateId: string | undefined,
  ): BaseNextEditModelProvider {
    switch (templateId) {
      case NEXT_EDIT_TEMPLATES.MERCURY_CODER:
        return new MercuryCoderProvider();
      case NEXT_EDIT_TEMPLATES.INSTINCT:
        return new InstinctProvider();
      default:
        throw new Error(
          "Next-edit template is unknown for this model, so next edit is disabled. Set capabilities next_edit_template:<id> in app settings, or choose a model whose catalog metadata declares a next-edit template.",
        );
    }
  }
}
