import { ModelRole } from "@continuedev/shared/config/yaml-schema/browser";
import { createAsyncThunk } from "@reduxjs/toolkit";
import { ProfileDescription } from "@continuedev/shared/contracts/profile";
import { modelSelectionKey } from "@continuedev/shared/llm/modelSelection";
import { updateConfig } from "../slices/configSlice";
import { ThunkApiType } from "../store";

export const updateSelectedModelByRole = createAsyncThunk<
  void,
  {
    role: ModelRole;
    modelTitle: string;
    selectedProfile: ProfileDescription | null;
    onSave?: (save: "saving" | "saved" | "failed") => void;
  },
  ThunkApiType
>(
  "config/updateSelectedModel",
  async (
    { role, modelTitle, selectedProfile, onSave },
    { dispatch, extra, getState },
  ) => {
    if (!selectedProfile) {
      return;
    }

    const state = getState();

    const {
      config: { config },
    } = state;

    const models = state.config.config.modelsByRole[role] ?? [];
    const titleMatches = models.filter((m) => m.title === modelTitle);
    const model =
      models.find((m) => modelSelectionKey(m) === modelTitle) ??
      titleMatches.find((m) => !m.unavailable) ??
      titleMatches[0];

    if (!model) {
      console.error(
        `Model with title "${modelTitle}" not found for role "${role}"`,
      );
      return;
    }

    dispatch(
      updateConfig({
        ...config,
        selectedModelByRole: {
          ...config.selectedModelByRole,
          [role]: model,
        },
      }),
    );

    const selection = {
      role,
      profileId: selectedProfile.id,
      // Persist provider identity, not a display title that local
      // and SSH copies of one model can share.
      title: modelSelectionKey(model),
    };
    if (!onSave) {
      extra.ideMessenger.post("config/updateSelectedModel", selection);
      return;
    }
    onSave("saving");
    void extra.ideMessenger
      .request("config/updateSelectedModel", selection)
      .then(({ status }) => onSave(status === "success" ? "saved" : "failed"));
  },
);
