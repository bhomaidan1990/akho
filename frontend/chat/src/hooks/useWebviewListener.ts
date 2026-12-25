import { isTrustedMessage } from "../util/isTrustedMessage";
import type { ToWebviewProtocol } from "@continuedev/shared/protocol";
import { Message } from "@continuedev/shared/protocol/messenger";
import { useContext, useEffect } from "react";
import { IdeMessengerContext } from "../context/IdeMessenger";

export function useWebviewListener<T extends keyof ToWebviewProtocol>(
  messageType: T,
  handler: (data: ToWebviewProtocol[T][0]) => Promise<ToWebviewProtocol[T][1]>,
  dependencies?: any[],
  skip?: boolean,
) {
  const ideMessenger = useContext(IdeMessengerContext);

  useEffect(
    () => {
      let listener: (event: {
        data: Message<ToWebviewProtocol[T][0]>;
        source?: unknown;
        origin?: string;
      }) => Promise<void>;

      if (!skip) {
        listener = async (event) => {
          if (
            isTrustedMessage(event) &&
            event.data.messageType === messageType
          ) {
            const result = await handler(event.data.data);
            ideMessenger.respond(messageType, result, event.data.messageId);
          }
        };

        window.addEventListener("message", listener);
      }

      return () => {
        if (listener) {
          window.removeEventListener("message", listener);
        }
      };
    },
    dependencies ? [...dependencies, skip, ideMessenger] : [skip, ideMessenger],
  );
}
