import { act, fireEvent, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import {
  beginPlanAssessment,
  offerPlanAssessment,
  setComposerDraft,
  setMode,
} from "../redux/slices/sessionSlice";
import { renderWithProviders } from "../util/test/render";
import { PlanSuggestion } from "./PlanSuggestion";

const draft = (text: string) => ({
  type: "doc",
  content: [{ type: "paragraph", content: [{ type: "text", text }] }],
});

describe("PlanSuggestion after-send only", () => {
  it("never shows while typing, shows after offer, Skip routes Agent once", async () => {
    const view = await renderWithProviders(<PlanSuggestion />);
    await act(async () => {
      view.store.dispatch(setMode("agent"));
      view.store.dispatch(
        setComposerDraft(
          draft(
            "Refactor billing, migrate schema, update API, UI and tests",
          ) as any,
        ),
      );
    });
    expect(screen.queryByLabelText("Plan suggestion")).toBeNull();
    await act(async () => {
      view.store.dispatch(beginPlanAssessment({ turnId: "t1" }));
      view.store.dispatch(
        offerPlanAssessment({
          turnId: "t1",
          rationale: "Several dependent steps.",
          estimatedSteps: 5,
          subtaskOutline: ["Schema", "API", "UI"],
        }),
      );
    });
    expect(screen.getByLabelText("Plan suggestion")).toBeInTheDocument();
    expect(screen.getByText(/continue in Agent/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Skip" }));
    expect(view.store.getState().session.planAssessment?.decision).toBe(
      "agent",
    );
    expect(view.store.getState().session.mode).toBe("agent");
  });

  it("Switch routes same turn to Plan", async () => {
    const view = await renderWithProviders(<PlanSuggestion />);
    await act(async () => {
      view.store.dispatch(beginPlanAssessment({ turnId: "t2" }));
      view.store.dispatch(
        offerPlanAssessment({
          turnId: "t2",
          rationale: "Dependent steps.",
          estimatedSteps: 4,
          subtaskOutline: [],
        }),
      );
    });
    fireEvent.click(screen.getByRole("button", { name: "Switch to Plan" }));
    expect(view.store.getState().session.mode).toBe("plan");
    expect(view.store.getState().session.planAssessment?.decision).toBe("plan");
  });
});
