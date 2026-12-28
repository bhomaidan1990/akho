import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { SshMachineRows } from "./ModelSelect";

describe("SshMachineRows", () => {
  it("renders disconnected machine as Connect action, not a model", () => {
    const onToggle = vi.fn();
    render(
      <SshMachineRows
        machines={[{ id: "m1", label: "Machine A", state: "disconnected" }]}
        onToggle={onToggle}
      />,
    );
    expect(screen.getByTestId("ssh-machine-m1")).toBeInTheDocument();
    expect(screen.getByText("Disconnected")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Connect Machine A" }));
    expect(onToggle).toHaveBeenCalledWith(
      expect.objectContaining({ id: "m1" }),
    );
  });

  it("shows connecting and failure detail, connected offers Disconnect", () => {
    render(
      <SshMachineRows
        machines={[
          { id: "m1", label: "Machine A", state: "connecting" },
          { id: "m2", label: "Machine B", state: "connected" },
          {
            id: "m3",
            label: "Machine C",
            state: "failed",
            detail: "SSH failed",
          },
        ]}
        error="Could not connect Machine C: SSH failed"
        onToggle={vi.fn()}
      />,
    );
    expect(
      screen.getByRole("button", { name: "Connect Machine A" }),
    ).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Disconnect Machine B" }),
    ).toBeEnabled();
    expect(screen.getByRole("alert")).toHaveTextContent("SSH failed");
  });
});
