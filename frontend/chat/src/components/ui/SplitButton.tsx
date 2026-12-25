import { Menu, MenuButton, MenuItem, MenuItems } from "@headlessui/react";
import { ChevronDownIcon } from "@heroicons/react/24/outline";
import { ReactNode } from "react";

interface SplitButtonOption {
  label: string;
  title?: string;
  onClick: () => void;
  testId?: string;
}

interface SplitButtonProps {
  children: ReactNode;
  onClick: () => void;
  options: SplitButtonOption[];
  optionsLabel: string;
  outcome: "accept" | "reject";
  testId?: string;
  menuTestId?: string;
}

export function SplitButton({
  children,
  onClick,
  options,
  optionsLabel,
  outcome,
  testId,
  menuTestId,
}: SplitButtonProps) {
  return (
    <Menu as="div" className="relative my-1 flex items-stretch">
      <button
        type="button"
        data-testid={testId}
        onClick={onClick}
        className="review-button"
        data-outcome={outcome}
        data-bordered="true"
        data-split={options.length > 0 ? "main" : undefined}
      >
        {children}
      </button>
      {options.length > 0 && (
        <>
          <MenuButton
            data-testid={menuTestId}
            aria-label={optionsLabel}
            className="review-button"
            data-outcome={outcome}
            data-bordered="true"
            data-split="menu"
          >
            <ChevronDownIcon aria-hidden="true" />
          </MenuButton>
          <MenuItems
            anchor="top end"
            className="z-50 flex min-w-40 flex-col rounded-md border border-solid border-command-border bg-vsc-input-background p-1 shadow-lg"
          >
            {options.map((option) => (
              <MenuItem key={option.label}>
                <button
                  type="button"
                  title={option.title}
                  data-testid={option.testId}
                  onClick={option.onClick}
                  className="cursor-pointer rounded border-none bg-transparent px-2 py-1 text-left text-xs text-foreground data-[focus]:bg-list-active"
                >
                  {option.label}
                </button>
              </MenuItem>
            ))}
          </MenuItems>
        </>
      )}
    </Menu>
  );
}
