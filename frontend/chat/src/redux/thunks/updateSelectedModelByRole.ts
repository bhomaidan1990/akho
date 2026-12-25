import { ModelRole } from "@continuedev/shared/config/yaml-schema/browser";
import { createAsyncThunk } from "@reduxjs/toolkit";
import { ProfileDescription } from "@continuedev/shared/contracts/profile";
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

    const model = state.config.config.modelsByRole[role]?.find(
      (m) => m.title === modelTitle,
    );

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
      title: modelTitle,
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
