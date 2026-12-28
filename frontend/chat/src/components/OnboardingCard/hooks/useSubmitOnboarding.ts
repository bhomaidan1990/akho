import type { LocalOnboardingModels } from "@continuedev/shared/config/onboarding";
import { OnboardingModes } from "@continuedev/shared/protocol/core";
import { useContext } from "react";
import { IdeMessengerContext } from "../../../context/IdeMessenger";
import { getLocalStorage, setLocalStorage } from "../../../util/localStorage";
import { useOnboardingCard } from "./useOnboardingCard";

export function useSubmitOnboarding(mode: OnboardingModes, isDialog = false) {
  const ideMessenger = useContext(IdeMessengerContext);
  const { close: closeOnboardingCard } = useOnboardingCard();

  function submitOnboarding(
    provider?: string,
    apiKey?: string,
    localModels?: LocalOnboardingModels,
  ) {
    const onboardingStatus = getLocalStorage("onboardingStatus");

    // Always close the onboarding card and update app settings
    closeOnboardingCard(isDialog);

    ideMessenger.post("onboarding/complete", {
      mode,
      provider,
      apiKey,
      localModels,
    });

    if (onboardingStatus === "Started") {
      // Local state
      setLocalStorage("onboardingStatus", "Completed");
    }

    ideMessenger.post("config/openProfile", { profileId: undefined });
  }

  return {
    submitOnboarding,
  };
}
