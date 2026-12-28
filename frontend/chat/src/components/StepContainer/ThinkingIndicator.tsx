import { ChatHistoryItem } from "@continuedev/shared";
import { useEffect, useState } from "react";
import { useAppSelector } from "../../redux/hooks";
import { selectSelectedChatModel } from "../../redux/slices/configSlice";

interface ThinkingIndicatorProps {
  historyItem: ChatHistoryItem;
}
// Harness state for a silent round: ellipses for reasoning models, an
// elapsed "Thought Xs" for models without a thinking channel.
const ThinkingIndicator = ({ historyItem }: ThinkingIndicatorProps) => {
  // Animation for thinking ellipses
  const [animation, setAnimation] = useState(2);
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const start = Date.now();
    const interval = setInterval(() => {
      setAnimation((prevState) => (prevState === 2 ? 0 : prevState + 1));
    }, 600);
    const clock = setInterval(() => {
      setSeconds(Math.floor((Date.now() - start) / 1000));
    }, 1000);
    return () => {
      clearInterval(interval);
      clearInterval(clock);
    };
  }, []);

  const selectedModel = useAppSelector(selectSelectedChatModel);
  const isStreaming = useAppSelector((state) => state.session.isStreaming);

  const hasContent = Array.isArray(historyItem.message.content)
    ? !!historyItem.message.content.length
    : !!historyItem.message.content;
  const isReasoning = selectedModel?.capabilities?.reasoning ?? false;
  const isThinking =
    isStreaming && !historyItem.isGatheringContext && !hasContent;
  if (!isThinking) {
    return null;
  }

  return (
    <div className="px-2 py-2">
      <span className="text-lightgray">
        {isReasoning
          ? `Thinking.${".".repeat(animation)}`
          : `Thought ${seconds}s`}
      </span>
    </div>
  );
};

export default ThinkingIndicator;
