import { act, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { MockIdeMessenger } from "../context/MockIdeMessenger";
import { WebReaderCard } from "../pages/config/sections/WebReaderCard";
import { renderWithProviders } from "../util/test/render";
import { WebReaderCredits } from "./WebReaderCredits";

function messengerWith(creditsLeft: number, mode: "paid" | "free" = "paid") {
  const mockIdeMessenger = new MockIdeMessenger();
  mockIdeMessenger.responses["webReader/getStatus"] = {
    hasKey: true,
    mode,
    creditsLeft,
  };
  return mockIdeMessenger;
}

describe("WebReaderCredits", () => {
  it("shows the credit number and follows live updates", async () => {
    await renderWithProviders(<WebReaderCredits />, {
      mockIdeMessenger: messengerWith(998.14),
    });
    const credits = await screen.findByTestId("web-reader-credits");
    expect(credits).toHaveTextContent("998.1 credits");
    expect(credits).not.toHaveTextContent("Free");

    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            messageType: "webReader/status",
            messageId: "1",
            data: { hasKey: true, mode: "free", creditsLeft: 0 },
          },
        }),
      );
    });
    await waitFor(() => expect(credits).toHaveTextContent("0 credits · Free"));
  });

  it("stays hidden without a key", async () => {
    await renderWithProviders(<WebReaderCredits />);
    expect(screen.queryByTestId("web-reader-credits")).toBeNull();
  });
});

describe("WebReaderCard", () => {
  it("saves a key, shows the balance and removes the key", async () => {
    const mockIdeMessenger = new MockIdeMessenger();
    const saved: string[] = [];
    mockIdeMessenger.responseHandlers["webReader/setKey"] = async ({
      apiKey,
    }) => {
      saved.push(apiKey);
      return apiKey
        ? { hasKey: true, mode: "paid", creditsLeft: 1000 }
        : { hasKey: false, mode: "free" };
    };
    const { user } = await renderWithProviders(<WebReaderCard />, {
      mockIdeMessenger,
    });
    await user.type(screen.getByLabelText("Crawl4AI API key"), "test-key");
    await user.click(screen.getByRole("button", { name: "Save key" }));
    expect(await screen.findByTestId("web-reader-balance")).toHaveTextContent(
      "1,000 credits",
    );
    await user.click(screen.getByRole("button", { name: "Remove key" }));
    expect(await screen.findByLabelText("Crawl4AI API key")).toHaveValue("");
    expect(saved).toEqual(["test-key", ""]);
  });
});
