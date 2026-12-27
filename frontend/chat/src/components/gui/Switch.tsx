import { InformationCircleIcon } from "@heroicons/react/24/outline";
import React, { ReactNode } from "react";
import { ToolTip } from "./Tooltip";

type ToggleSwitchProps = {
  isToggled: boolean;
  onToggle: () => void;
  text: string;
  ariaLabel?: string;
  ariaDescribedBy?: string;
  size?: number;
  showIfToggled?: ReactNode;
  disabled?: boolean;
  tooltip?: string;
};

const ToggleSwitch: React.FC<ToggleSwitchProps> = ({
  isToggled,
  onToggle,
  text,
  ariaLabel,
  ariaDescribedBy,
  size = 16,
  showIfToggled,
  disabled = false,
  tooltip,
}) => {
  return (
    <div
      className={`flex select-none items-center justify-between gap-3 ${disabled ? "cursor-not-allowed" : "cursor-pointer"}`}
    >
      <span className="truncate-right flex items-center gap-x-1">
        {text}{" "}
        {tooltip && (
          <ToolTip content={tooltip}>
            <InformationCircleIcon className="h-3 w-3" />
          </ToolTip>
        )}
      </span>
      <div className="flex flex-row items-center gap-1">
        {isToggled && !!showIfToggled && showIfToggled}
        <button
          type="button"
          role="switch"
          aria-checked={isToggled}
          aria-label={ariaLabel || text || tooltip}
          aria-describedby={ariaDescribedBy}
          disabled={disabled}
          className="toggle-switch"
          onClick={
            disabled
              ? undefined
              : (e) => {
                  e.stopPropagation();
                  onToggle();
                }
          }
          style={{
            height: size,
            width: size * 1.75,
          }}
        >
          <span
            style={{
              transform: isToggled ? `translateX(${size * 0.75}px)` : undefined,
            }}
          />
        </button>
      </div>
    </div>
  );
};

export default ToggleSwitch;
