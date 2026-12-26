import { LOCAL_ONBOARDING_PROVIDER_TITLE } from "@continuedev/shared/config/onboarding";
import { OnboardingModes } from "@continuedev/shared/protocol/core";
import { useContext, useEffect, useState } from "react";
import { Button } from "../..";
import { useAuth } from "../../../context/Auth";
import { IdeMessengerContext } from "../../../context/IdeMessenger";
import { useAppDispatch } from "../../../redux/hooks";
import { setDialogMessage, setShowDialog } from "../../../redux/slices/uiSlice";
import { updateSelectedModelByRole } from "../../../redux/thunks/updateSelectedModelByRole";
import { useSubmitOnboarding } from "../hooks/useSubmitOnboarding";
import { OllamaStatus } from "./OllamaStatus";

const OLLAMA_CHECK_INTERVAL_MS = 3000;

interface OnboardingLocalTabProps {
  isDialog?: boolean;
}

/**
 * Local onboarding uses only discovered model names from the local
 * server. The user selects which discovered model fills each role;
 * no model name is a hardcoded default or preference.
 */
export function OnboardingLocalTab({ isDialog }: OnboardingLocalTabProps) {
  const dispatch = useAppDispatch();
  const ideMessenger = useContext(IdeMessengerContext);
  const { submitOnboarding } = useSubmitOnboarding(
    OnboardingModes.LOCAL,
    isDialog,
  );
  const [discoveredModels, setDiscoveredModels] = useState<string[]>([]);
  const [chatModel, setChatModel] = useState("");
  const [autocompleteModel, setAutocompleteModel] = useState("");
  const [embedModel, setEmbedModel] = useState("");
  const { selectedProfile } = useAuth();
  const [isOllamaConnected, setIsOllamaConnected] = useState(false);

  useEffect(() => {
    const fetchDiscoveredModels = async () => {
      try {
        const result = await ideMessenger.request("llm/listModels", {
          title: LOCAL_ONBOARDING_PROVIDER_TITLE,
        });
        if (result.status === "success") {
          const models = result.content ?? [];
          setDiscoveredModels(models);
          setIsOllamaConnected(!!result.content);
          setChatModel((current) =>
            models.includes(current) ? current : (models[0] ?? ""),
          );
        } else {
          throw new Error("Failed to fetch models");
        }
      } catch (error) {
        console.error("Error fetching models:", error);
        setIsOllamaConnected(false);
      }
    };

    const intervalId = setInterval(
      fetchDiscoveredModels,
      OLLAMA_CHECK_INTERVAL_MS,
    );
    void fetchDiscoveredModels();
    return () => clearInterval(intervalId);
  }, []);

  const onClickSubmitOnboarding = () => {
    submitOnboarding(undefined, undefined, {
      chat: chatModel || undefined,
      autocomplete: autocompleteModel || undefined,
      embed: embedModel || undefined,
    });
    if (isDialog) {
      dispatch(setDialogMessage(undefined));
      dispatch(setShowDialog(false));
    }
    if (chatModel) {
      void dispatch(
        updateSelectedModelByRole({
          selectedProfile,
          role: "chat",
          modelTitle: chatModel,
        }),
      );
    }
  };

  const onClickSkip = () => {
    submitOnboarding();
    ideMessenger.post("config/openProfile", { profileId: undefined });
    if (isDialog) {
      dispatch(setDialogMessage(undefined));
      dispatch(setShowDialog(false));
    }
  };

  const roleSelect = (
    label: string,
    value: string,
    onChange: (value: string) => void,
    optional: boolean,
  ) => (
    <label className="flex flex-col gap-1 text-sm">
      <span className="font-semibold">{label}</span>
      <select
        className="rounded border border-border bg-background px-2 py-1"
        value={value}
        onChange={(event) => onChange(event.target.value)}
      >
        {optional && <option value="">None</option>}
        {discoveredModels.map((model) => (
          <option key={model} value={model}>
            {model}
          </option>
        ))}
      </select>
    </label>
  );

  return (
    <div className="flex h-full w-full items-center justify-center">
      <div className="w-full max-w-md">
        <div className="mt-3 flex flex-col gap-3 px-2">
          <div className="flex flex-col">
            <p className="mb-1 text-sm font-semibold leading-tight text-foreground">
              Install Ollama
            </p>
            <OllamaStatus isOllamaConnected={isOllamaConnected} />
          </div>

          {discoveredModels.length === 0 ? (
            <p className="text-sm text-description-muted">
              No local models discovered yet. Pull any model in Ollama, then
              this list will show the discovered names for you to assign to each
              role.
            </p>
          ) : (
            <>
              {roleSelect("Chat model", chatModel, setChatModel, false)}
              {roleSelect(
                "Autocomplete model (optional)",
                autocompleteModel,
                setAutocompleteModel,
                true,
              )}
              {roleSelect(
                "Embeddings model (optional)",
                embedModel,
                setEmbedModel,
                true,
              )}
            </>
          )}

          <div className="mt-4 w-full">
            <Button
              onClick={onClickSubmitOnboarding}
              className="w-full cursor-pointer hover:opacity-90"
              disabled={!chatModel}
            >
              Connect
            </Button>
            <div className="w-full text-center">
              <span
                className="cursor-pointer text-description-muted underline"
                onClick={onClickSkip}
              >
                Skip and configure manually
              </span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
