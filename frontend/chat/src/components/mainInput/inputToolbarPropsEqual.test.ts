import { describe, expect, it } from "vitest";
import { inputToolbarPropsEqual } from "./inputToolbarPropsEqual";

const onEnter = () => {};
const base = {
  onEnter,
  hidden: false,
  activeKey: null,
  toolbarOptions: {},
  disabled: false,
  isMainInput: true,
};

describe("inputToolbarPropsEqual (submit-button wiring)", () => {
  it("equal when nothing changed", () => {
    expect(inputToolbarPropsEqual(base, { ...base })).toBe(true);
    expect(inputToolbarPropsEqual(base, { ...base, toolbarOptions: {} })).toBe(
      true,
    );
  });

  it("not equal when onEnter identity changes (no stale submit closure)", () => {
    expect(inputToolbarPropsEqual(base, { ...base, onEnter: () => {} })).toBe(
      false,
    );
  });

  it("not equal when other callbacks change", () => {
    expect(
      inputToolbarPropsEqual(base, { ...base, onAddContextItem: () => {} }),
    ).toBe(false);
    expect(
      inputToolbarPropsEqual(base, { ...base, onImageFilesSelected: () => {} }),
    ).toBe(false);
    expect(inputToolbarPropsEqual(base, { ...base, onClick: () => {} })).toBe(
      false,
    );
  });

  it("not equal when disabled/hidden/activeKey/options change", () => {
    expect(inputToolbarPropsEqual(base, { ...base, disabled: true })).toBe(
      false,
    );
    expect(inputToolbarPropsEqual(base, { ...base, hidden: true })).toBe(false);
    expect(inputToolbarPropsEqual(base, { ...base, activeKey: "Meta" })).toBe(
      false,
    );
    expect(
      inputToolbarPropsEqual(base, {
        ...base,
        toolbarOptions: { enterText: "Edit" },
      }),
    ).toBe(false);
  });
});
