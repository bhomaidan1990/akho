import { LLMFullCompletionOptions } from "..";
import { testLLM } from "../test/fixtures";
import { ChatDescriber } from "./chatDescriber";

describe("ChatDescriber", () => {
  beforeEach(() => {
    (ChatDescriber as any).loggedTitleFailure = false;
    // Reset the prompt to the initial value before each test
    ChatDescriber.prompt =
      "Given the following... please reply with a short summary that is 4-12 words in length, you should summarize what the user is asking for OR what the user is trying to accomplish. You should only respond with the summary, no additional text or explanation, you don't need ending punctuation.\n\n";
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe("describe method", () => {
    it("should return empty result if ChatDescriber.prompt is undefined", async () => {
      ChatDescriber.prompt = undefined;

      const result = await ChatDescriber.describe(testLLM, {}, "Test message");

      expect(result).toEqual({});
    });

    it("should return empty result if message is empty after cleaning", async () => {
      const message = "   ";

      const result = await ChatDescriber.describe(testLLM, {}, message);

      expect(result).toEqual({});
    });

    it("should set completionOptions.maxTokens to 16", async () => {
      const message = "Test message";
      const completionOptions: LLMFullCompletionOptions = { temperature: 0.7 };

      testLLM.chatStreams = [[{ role: "assistant", content: "Test response" }]];

      await ChatDescriber.describe(testLLM, completionOptions, message);

      expect(completionOptions.maxTokens).toBe(ChatDescriber.maxTokens);
      expect(completionOptions.reasoning).toBe(false);
    });

    it("should return processed content from the model response", async () => {
      const message = "Test message";
      const modelResponseContent = "Model response content";
      const expectedResult = { title: "Model response content" };

      testLLM.chatStreams = [
        [{ role: "assistant", content: modelResponseContent }],
      ];

      const result = await ChatDescriber.describe(testLLM, {}, message);

      expect(result).toEqual(expectedResult);
    });

    it("returns title failure for a calm GUI notice and logs once", async () => {
      const message = "Test message";
      const completionOptions: LLMFullCompletionOptions = {};
      const debugSpy = jest
        .spyOn(console, "debug")
        .mockImplementation(() => {});

      testLLM.chatStreams = [["ERROR"], ["ERROR"]];

      const first = await ChatDescriber.describe(
        testLLM,
        completionOptions,
        message,
      );
      const second = await ChatDescriber.describe(
        testLLM,
        completionOptions,
        message,
      );
      expect(first.error).toBeTruthy();
      expect(second.error).toBeTruthy();

      expect(debugSpy).toHaveBeenCalledTimes(1);
      expect(debugSpy).toHaveBeenCalledWith(
        expect.stringContaining("Chat title generation failed:"),
      );
    });
  });
});
