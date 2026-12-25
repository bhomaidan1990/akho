import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ImageAttachControl, VisionSupportNotice } from "./ImageAttachControl";
import {
  canAttachImages,
  shouldRejectImageFile,
  visionNotice,
} from "./visionSupport";

const notice =
  "This model cannot see images. Photo, screenshot, and image tools are disabled. Switch to a vision model to use them.";

describe("ImageAttachControl", () => {
  it("shows a focusable disabled photo option with the limitation", () => {
    const onSelect = vi.fn();
    render(
      <>
        <ImageAttachControl
          supportsImages={false}
          notice={notice}
          onImageFilesSelected={onSelect}
        />
        <VisionSupportNotice notice={notice} />
      </>,
    );
    const button = screen.getByTestId("attach-image-button");
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button.getAttribute("aria-label")).toContain(notice);
    expect(button.getAttribute("title")).toContain(notice);
    button.focus();
    expect(button).toHaveFocus();
    fireEvent.click(button);
    expect(onSelect).not.toHaveBeenCalled();
    expect(screen.getByTestId("vision-support-hint")).toHaveTextContent(notice);
  });

  it("updates immediately when switching to a vision model", () => {
    const { rerender } = render(
      <ImageAttachControl supportsImages={false} notice={notice} />,
    );
    expect(screen.getByTestId("attach-image-button")).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    rerender(<ImageAttachControl supportsImages notice={null} />);
    const button = screen.getByTestId("attach-image-button");
    expect(button).toHaveAttribute("aria-disabled", "false");
    expect(button).toHaveAttribute("aria-label", "Attach Image");
  });
});

describe("visionNotice", () => {
  it("is honest about unknown capability", () => {
    expect(
      visionNotice(
        { provider: "ollama", model: "mystery", title: "Mystery" } as any,
        undefined,
      ),
    ).toContain("Vision support is unknown");
  });

  it("explains image description fallback without claiming tools are off", () => {
    expect(
      visionNotice(
        {
          provider: "ollama",
          model: "text",
          title: "Text",
          capabilities: { uploadImage: false },
        } as any,
        {
          provider: "ollama",
          model: "vision",
          title: "Vision",
          capabilities: { uploadImage: true },
        } as any,
      ),
    ).toContain("described for it by Vision");
  });

  it("rejects only image files for non-vision models", () => {
    expect(
      shouldRejectImageFile({ type: "image/png", name: "a.png" }, false),
    ).toBe(true);
    expect(
      shouldRejectImageFile({ type: "text/plain", name: "a.txt" }, false),
    ).toBe(false);
    expect(
      shouldRejectImageFile({ type: "image/png", name: "a.png" }, true),
    ).toBe(false);
  });
});

describe("canAttachImages", () => {
  it("allows attach for text model with vision describer", () => {
    expect(
      canAttachImages(
        { provider: "ollama", model: "mistral", title: "Mistral" } as any,
        {
          provider: "ollama",
          model: "lfm3-vl",
          title: "LFM Vision & Tools",
          capabilities: { uploadImage: true },
        } as any,
      ),
    ).toBe(true);
  });
});
