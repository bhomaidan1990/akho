import { ToolPolicy } from "@continuedev/shared/tools/terminalSecurity";
import {
  ChevronRightIcon,
  ExclamationTriangleIcon,
} from "@heroicons/react/24/outline";
import { Tool } from "@continuedev/shared";
import { useEffect, useMemo, useState } from "react";
import { useDispatch } from "react-redux";
import { useAppSelector } from "../../../redux/hooks";
import {
  addTool,
  pinnedToolPolicy,
  setToolPolicy,
  toolDefinition,
} from "../../../redux/slices/uiSlice";

interface ToolPolicyItemProps {
  tool: Tool;
  duplicatesDetected: boolean;
  isGroupEnabled: boolean;
}

const POLICY_OPTIONS: {
  value: ToolPolicy;
  label: string;
  hint: string;
  checkedText: string;
}[] = [
  {
    value: "allowedWithoutPermission",
    label: "Auto",
    hint: "Runs without asking",
    checkedText: "text-success",
  },
  {
    value: "allowedWithPermission",
    label: "Ask",
    hint: "Asks you before each run",
    checkedText: "text-foreground",
  },
  {
    value: "disabled",
    label: "Off",
    hint: "Never offered to the model",
    checkedText: "text-description",
  },
];

interface PolicySwitchProps {
  label: string;
  value: ToolPolicy | undefined;
  onChange: (policy: ToolPolicy) => void;
  disabledReason?: string;
  testId?: string;
}

export function PolicySwitch(props: PolicySwitchProps) {
  const disabled = props.disabledReason !== undefined;
  return (
    <div
      role="radiogroup"
      aria-label={props.label}
      data-testid={props.testId}
      title={props.disabledReason}
      className={`flex flex-shrink-0 gap-0.5 rounded-md border border-solid border-border bg-background p-0.5 ${disabled ? "opacity-50" : ""}`}
    >
      {POLICY_OPTIONS.map((option) => {
        const checked = props.value === option.value;
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={checked}
            title={props.disabledReason ?? option.hint}
            disabled={disabled}
            className={`m-0 min-w-9 rounded border-none px-2 py-0.5 text-xs font-medium transition-colors ${checked ? `bg-list-active ${option.checkedText}` : "bg-transparent text-description-muted"} ${disabled ? "cursor-not-allowed" : checked ? "cursor-default" : "cursor-pointer hover:text-foreground"}`}
            onClick={() => {
              if (!checked) {
                props.onChange(option.value);
              }
            }}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

export function ToolPolicyItem(props: ToolPolicyItemProps) {
  const dispatch = useDispatch();
  const storedPolicy = useAppSelector(
    (state) => state.ui.toolSettings[props.tool.function.name],
  );
  const approvedDefinitions = useAppSelector(
    (state) => state.ui.approvedToolDefinitions,
  );
  const policy =
    storedPolicy &&
    pinnedToolPolicy(storedPolicy, props.tool, approvedDefinitions);
  const [isExpanded, setIsExpanded] = useState(false);

  useEffect(() => {
    if (!policy) {
      dispatch(addTool(props.tool));
    }
  }, [props.tool.function.name, policy]);

  const parameters = useMemo(() => {
    if (props.tool.function.parameters?.properties) {
      return Object.entries(props.tool.function.parameters.properties).map(
        ([name, schema]) =>
          [name, schema] as [string, { description: string; type: string }],
      );
    }
    return undefined;
  }, [props.tool.function.parameters]);

  if (!policy) {
    return null;
  }
  const name = props.tool.originalFunctionName ?? props.tool.function.name;
  const title = props.tool.displayTitle || name;

  return (
    <div className="px-3 py-2.5">
      <div className="flex items-center gap-3">
        <button
          type="button"
          className="m-0 flex min-w-0 flex-1 cursor-pointer items-start gap-2 border-none bg-transparent p-0 text-left text-inherit"
          aria-expanded={isExpanded}
          onClick={() => setIsExpanded((value) => !value)}
        >
          <ChevronRightIcon
            className={`mt-1 h-3 w-3 flex-shrink-0 text-description-muted transition-transform ${isExpanded ? "rotate-90" : ""}`}
          />
          <span className="min-w-0">
            <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
              {props.tool.faviconUrl && (
                <img
                  src={props.tool.faviconUrl}
                  alt=""
                  className="h-3.5 w-3.5 flex-shrink-0"
                />
              )}
              <span className="text-sm font-medium">{title}</span>
              {title !== name && (
                <code className="text-2xs text-description-muted">{name}</code>
              )}
              {props.duplicatesDetected && (
                <span
                  className="inline-flex items-center gap-0.5 text-2xs text-warning"
                  title="Another tool has the same name, so their settings conflict"
                >
                  <ExclamationTriangleIcon className="h-3 w-3" />
                  Duplicate name
                </span>
              )}
            </span>
            {!isExpanded && props.tool.function.description && (
              <span className="mt-0.5 line-clamp-1 text-xs text-description">
                {props.tool.function.description}
              </span>
            )}
          </span>
        </button>

        <PolicySwitch
          label={`When ${title} may run`}
          value={policy}
          testId={`tool-policy-item-${props.tool.function.name}`}
          disabledReason={
            props.isGroupEnabled
              ? undefined
              : "Tools from this group are turned off"
          }
          onChange={(value) =>
            dispatch(
              setToolPolicy({
                toolName: props.tool.function.name,
                policy: value,
                definition: toolDefinition(props.tool),
              }),
            )
          }
        />
      </div>

      {isExpanded && (
        <div className="ml-5 mt-2 space-y-2 text-xs">
          {props.tool.function.description && (
            <p className="m-0 whitespace-pre-wrap text-description">
              {props.tool.function.description}
            </p>
          )}
          {parameters && parameters.length > 0 && (
            <ul className="m-0 list-none space-y-1 rounded-md border border-solid border-border bg-background p-2">
              {parameters.map(([param, schema]) => (
                <li key={param}>
                  <code>{param}</code>
                  <span className="ml-1 text-description-muted">
                    {schema.type ?? "unknown"}
                  </span>
                  {schema.description && (
                    <span className="ml-1 text-description">
                      {schema.description}
                    </span>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
