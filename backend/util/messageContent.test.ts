import {
  stripImages,
  renderChatMessage,
  renderContextItems,
  normalizeToMessageParts,
} from "@continuedev/shared/util/messageContent";
import {
  ChatMessage,
  ContextItem,
  MessageContent,
  MessagePart,
} from "../index.js";

describe("messageContent utility functions", () => {
  describe("stripImages", () => {
    it("should return the string as is if messageContent is a string", () => {
      const content: MessageContent = "This is a test message.";
      expect(stripImages(content)).toBe("This is a test message.");
    });

    it("should strip out image parts and join text parts of a message", () => {
      const content: MessageContent = [
        { type: "text", text: "This is" },
        {
          type: "imageUrl",
          imageUrl: { url: "http://example.com/image1.png" },
        },
        { type: "text", text: "a test message." },
      ];
      expect(stripImages(content)).toBe("This is\na test message.");
    });
  });

  describe("renderChatMessage", () => {
    it("should render user, assistant, or system messages with stripped image content", () => {
      const message: ChatMessage = {
        role: "assistant",
        content: [
          { type: "text", text: "Hello," },
          {
            type: "imageUrl",
            imageUrl: { url: "http://example.com/image.png" },
          },
          { type: "text", text: "world!" },
        ],
      };
      expect(renderChatMessage(message)).toBe("Hello,\nworld!");
    });

    it("sanitizes tool markers without eating chunk whitespace", () => {
      expect(
        renderChatMessage({ role: "assistant", content: "A cube " }) +
          renderChatMessage({
            role: "assistant",
            content: "in three views.",
          }),
      ).toBe("A cube in three views.");
      expect(
        renderChatMessage({ role: "assistant", content: "line3\n" }) +
          renderChatMessage({ role: "assistant", content: "line4" }),
      ).toBe("line3\nline4");
      expect(
        renderChatMessage({
          role: "assistant",
          content: "Done.[TOOL_CALLS]tool] banana",
        }),
      ).toBe("Done. banana");
      expect(
        renderChatMessage({
          role: "assistant",
          content: 'Checking.[TOOL_CALLS]ls[ARGS]{"dirPath":"."} Done.',
        }),
      ).toBe("Checking. Done.");
      expect(
        renderChatMessage({ role: "assistant", content: "Checking.[TOOL_" }) +
          renderChatMessage({
            role: "assistant",
            content: "CALLS]tool]Done.",
          }),
      ).toBe("Checking.Done.");
      expect(
        renderChatMessage({
          role: "assistant",
          content: [
            { type: "text", text: "Checking.[TOOL_" },
            { type: "text", text: "CALLS]tool]Done." },
          ],
        }),
      ).not.toContain("TOOL_CALLS");
      expect(
        renderChatMessage({
          role: "thinking",
          content: "Thinking.[TOOL_CALLS]tool]",
        }),
      ).toBe("Thinking.");
      expect(
        renderChatMessage({
          role: "user",
          content: "Why did [TOOL_CALLS]tool] appear?",
        }),
      ).toBe("Why did [TOOL_CALLS]tool] appear?");
    });

    it("sanitizes whitespace and payload marker forms, keeps prose mentions", () => {
      const clean = (content: string) =>
        renderChatMessage({ role: "assistant", content });
      expect(clean("Done.[TOOL_CALLS] tool] banana")).toBe("Done. banana");
      expect(clean("Done.[TOOL_CALLS]\ntool] banana")).toBe("Done. banana");
      expect(
        clean(
          'Checking.[TOOL_CALLS][{"name":"ls","arguments":{"dirPath":"."}}] Done.',
        ),
      ).toBe("Checking. Done.");
      expect(
        clean('Checking.[TOOL_CALLS] [{"name":"ls","arguments":{}}] Done.'),
      ).toBe("Checking. Done.");
      expect(
        clean('Checking.[TOOL_CALLS] {"name":"ls","arguments":{}} Done.'),
      ).toBe("Checking. Done.");
      expect(clean('Checking.[TOOL_CALLS]ls {"dirPath":"."} Done.')).toBe(
        "Checking. Done.",
      );
      expect(clean("Done.[/TOOL_CALLS] banana")).toBe("Done. banana");
      expect(clean("Done.[TOOL_CALLS] ") + clean("tool] banana")).toBe(
        "Done. banana",
      );
      expect(clean("The [TOOL_CALLS] marker is Mistral syntax.")).toBe(
        "The [TOOL_CALLS] marker is Mistral syntax.",
      );
      expect(clean("The [TOOL_CALLS] tool is syntax here.")).toBe(
        "The [TOOL_CALLS] tool is syntax here.",
      );
    });

    it("preserves ordinary JSON after the marker, removes valid call payloads", () => {
      const clean = (content: string) =>
        renderChatMessage({ role: "assistant", content });
      expect(
        clean('Example: [TOOL_CALLS] {"example": true, "count": 2} shown.'),
      ).toBe('Example: [TOOL_CALLS] {"example": true, "count": 2} shown.');
      expect(clean('Example: [TOOL_CALLS][{"example": true}] shown.')).toBe(
        'Example: [TOOL_CALLS][{"example": true}] shown.',
      );
      expect(
        clean('Example: [TOOL_CALLS] [{"label": "a"}, {"label": "b"}] shown.'),
      ).toBe('Example: [TOOL_CALLS] [{"label": "a"}, {"label": "b"}] shown.');
      expect(
        clean(
          'Checking.[TOOL_CALLS] {"name":"ls","arguments":{"dirPath":"."}} Done.',
        ),
      ).toBe("Checking. Done.");
      expect(
        clean(
          'Checking.[TOOL_CALLS][{"name":"ls","arguments":{"dirPath":"."}}] Done.',
        ),
      ).toBe("Checking. Done.");
    });

    it("should render tool messages as is", () => {
      const message: ChatMessage = {
        role: "tool",
        content: "Command output message",
        toolCallId: "1",
      };
      expect(renderChatMessage(message)).toBe("Command output message");
    });
  });

  describe("renderContextItems", () => {
    it("should concatenate the content of context items with two newlines", () => {
      const items: ContextItem[] = [
        {
          content: "Context Item 1",
          name: "Item1",
          description: "Description1",
        },
        {
          content: "Context Item 2",
          name: "Item2",
          description: "Description2",
        },
      ];
      expect(renderContextItems(items)).toBe(
        "Context Item 1\n\nContext Item 2",
      );
    });
  });

  describe("normalizeToMessageParts", () => {
    it("should normalize user, assistant, or system messages to MessagePart array", () => {
      const message: ChatMessage = {
        role: "user",
        content: "This is a test message.",
      };
      const expected: MessagePart[] = [
        { type: "text", text: "This is a test message." },
      ];
      expect(normalizeToMessageParts(message)).toEqual(expected);
    });

    it("should normalize tool messages to MessagePart array", () => {
      const message: ChatMessage = {
        role: "tool",
        content: "Tool message content",
        toolCallId: "1",
      };
      const expected: MessagePart[] = [
        { type: "text", text: "Tool message content" },
      ];
      expect(normalizeToMessageParts(message)).toEqual(expected);
    });
  });
});
