import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChatHistoryItemWithMessageId } from "../../redux/slices/sessionSlice";

/**
 * Only reset scroll state when a new user message is added to the chat.
 * We don't want to auto-scroll on new tool response messages.
 */
function getNumUserMsgs(history: ChatHistoryItemWithMessageId[]) {
  return history.filter((msg) => msg.message.role === "user").length;
}

function scrollToEnd(elem: HTMLDivElement | null) {
  if (elem) {
    elem.scrollTop = elem.scrollHeight;
  }
}

export const useAutoScroll = (
  ref: React.RefObject<HTMLDivElement | null>,
  history: ChatHistoryItemWithMessageId[],
) => {
  const [userHasScrolled, setUserHasScrolled] = useState(false);
  const lastScrollTop = useRef(0);
  const numUserMsgs = useMemo(() => getNumUserMsgs(history), [history.length]);

  useEffect(() => {
    setUserHasScrolled(false);
  }, [numUserMsgs]);

  useEffect(() => {
    if (!ref.current || history.length === 0) return;

    const handleScroll = () => {
      const elem = ref.current;
      if (!elem) return;

      const isAtBottom =
        elem.scrollHeight - elem.scrollTop - elem.clientHeight < 2;
      if (isAtBottom) {
        setUserHasScrolled(false);
      } else if (elem.scrollTop < lastScrollTop.current) {
        setUserHasScrolled(true);
      }
      lastScrollTop.current = elem.scrollTop;
    };

    const resizeObserver = new ResizeObserver(() => {
      if (!userHasScrolled) {
        scrollToEnd(ref.current);
      }
    });

    ref.current.addEventListener("scroll", handleScroll);

    // Observe the container
    resizeObserver.observe(ref.current);

    // Observe all immediate children
    Array.from(ref.current.children).forEach((child) => {
      resizeObserver.observe(child);
    });

    return () => {
      resizeObserver.disconnect();
      ref.current?.removeEventListener("scroll", handleScroll);
    };
  }, [ref, history.length, userHasScrolled]);

  const jumpToBottom = useCallback(() => {
    setUserHasScrolled(false);
    scrollToEnd(ref.current);
  }, [ref]);

  return {
    showJumpToBottom: userHasScrolled && history.length > 0,
    jumpToBottom,
  };
};
