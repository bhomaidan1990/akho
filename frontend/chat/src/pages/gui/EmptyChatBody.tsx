import { ConversationStarterCards } from "../../components/ConversationStarters";
import { MemorySuggestions } from "../../components/memory/MemorySuggestions";
import { OnboardingCard } from "../../components/OnboardingCard";
import { useAppSelector } from "../../redux/hooks";

export interface EmptyChatBodyProps {
  showOnboardingCard?: boolean;
}

export function EmptyChatBody({ showOnboardingCard }: EmptyChatBodyProps) {
  const memoryEnabled = useAppSelector((state) => state.ui.memoryEnabled);
  if (showOnboardingCard) {
    return (
      <div className="mx-2 mt-6">
        <OnboardingCard />
      </div>
    );
  }

  return (
    <div className="mx-2 mt-2">
      {memoryEnabled && <MemorySuggestions limit={3} />}
      <ConversationStarterCards />
    </div>
  );
}
