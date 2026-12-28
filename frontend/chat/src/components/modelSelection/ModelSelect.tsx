import {
  ArrowPathIcon,
  ChevronDownIcon,
  Cog6ToothIcon,
  PlusIcon,
} from "@heroicons/react/24/outline";
import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useAuth } from "../../context/Auth";
import { AddModelForm } from "../../forms/AddModelForm";
import { useAppDispatch, useAppSelector } from "../../redux/hooks";
import { setDialogMessage, setShowDialog } from "../../redux/slices/uiSlice";
import { modelSelectionKey } from "@continuedev/shared/llm/modelSelection";
import { updateSelectedModelByRole } from "../../redux/thunks/updateSelectedModelByRole";
import { getMetaKeyLabel, isMetaEquivalentKeyPressed } from "../../util";
import { CONFIG_ROUTES } from "../../util/navigation";
import {
  Button,
  Listbox,
  ListboxButton,
  ListboxOption,
  ListboxOptions,
  useFontSize,
} from "../ui";
import { Divider } from "../ui/Divider";
import { ModelLocationBadge } from "./ModelLocationBadge";

interface ModelOptionProps {
  option: Option;
  idx: number;
  showMissingApiKeyMsg: boolean;
  isSelected?: boolean;
}

export interface SshMachineRow {
  id: string;
  label: string;
  state: "connecting" | "connected" | "offline" | "failed" | "disconnected";
  detail?: string;
}

interface SshMachineBridge {
  list(): Promise<SshMachineRow[]>;
  setConnected(id: string, connected: boolean): Promise<SshMachineRow[]>;
}

function sshMachineBridge(): SshMachineBridge | undefined {
  return (window as unknown as { desktopSshMachines?: SshMachineBridge })
    .desktopSshMachines;
}

export function SshMachineRows({
  machines,
  busyId,
  error,
  onToggle,
}: {
  machines: SshMachineRow[];
  busyId?: string;
  error?: string;
  onToggle: (machine: SshMachineRow) => void;
}) {
  if (!machines.length) return null;
  return (
    <div
      className="border-b border-border px-1.5 py-1"
      aria-label="SSH machines"
    >
      {machines.map((machine) => {
        const connected = machine.state === "connected";
        const connecting =
          machine.state === "connecting" || busyId === machine.id;
        return (
          <div
            key={machine.id}
            className="flex items-center justify-between gap-2 py-1"
            data-testid={`ssh-machine-${machine.id}`}
          >
            <div className="flex min-w-0 items-center gap-2">
              <ModelLocationBadge
                provider="ollama"
                modelTitle={machine.label}
                origin="ssh"
                originName={machine.label}
              />
              <span className="min-w-0">
                <span className="block truncate">{machine.label}</span>
                <span className="block text-[10px] text-description">
                  {connecting
                    ? "Connecting..."
                    : connected
                      ? "Connected"
                      : machine.detail || "Disconnected"}
                </span>
              </span>
            </div>
            <Button
              variant="ghost"
              size="sm"
              disabled={connecting}
              aria-label={`${connected ? "Disconnect" : "Connect"} ${machine.label}`}
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                onToggle(machine);
              }}
            >
              {connecting ? "Connecting" : connected ? "Disconnect" : "Connect"}
            </Button>
          </div>
        );
      })}
      {error && (
        <div role="alert" className="py-1 text-[10px] text-error">
          {error}
        </div>
      )}
    </div>
  );
}

interface Option {
  value: string;
  title: string;
  provider?: string;
  apiBase?: string;
  origin?: string;
  originName?: string;
  /** hasKey only: UI payloads never carry the key value (PR-1.3). */
  hasKey?: boolean;
  sourceFile?: string;
}

function modelSelectTitle(model: any): string {
  if (model?.title) return model?.title;
  if (model?.model !== undefined && model?.model.trim() !== "") {
    if (model?.class_name) {
      return `${model?.class_name} - ${model?.model}`;
    }
    return model?.model;
  }
  return model?.class_name;
}

/**makeshift way to close the headlessui listbox due to absence of open state on the listbox */
function closeDropDown(button: HTMLButtonElement | null) {
  if (!button) return;
  button.classList.add("hidden");
  setTimeout(() => {
    button.classList.remove("hidden");
  });
}

function ModelOption({
  option,
  idx,
  showMissingApiKeyMsg,
  isSelected,
}: ModelOptionProps) {
  const navigate = useNavigate();

  function handleOptionClick(e: any) {
    if (showMissingApiKeyMsg) {
      e.preventDefault();
      e.stopPropagation();
    }
  }

  function handleConfigureClick(e: React.MouseEvent) {
    e.stopPropagation();
    navigate(CONFIG_ROUTES.MODELS);
  }

  return (
    <ListboxOption
      key={idx}
      disabled={showMissingApiKeyMsg}
      value={option.value}
      onClick={handleOptionClick}
      className={`group ${isSelected ? "bg-list-active text-list-active-foreground" : ""}`}
    >
      <div className="flex w-full items-center justify-between gap-5">
        <div className="flex min-w-0 items-center gap-2 py-0.5">
          <ModelLocationBadge
            provider={option.provider}
            apiBase={option.apiBase}
            modelTitle={option.title}
            origin={option.origin}
            originName={option.originName}
          />
          <span className="min-w-0 [overflow-wrap:anywhere]">
            {option.title}
            {showMissingApiKeyMsg && (
              <span className="ml-1.5 text-[10px] italic">
                (Missing API key)
              </span>
            )}
          </span>
        </div>
        <Button
          variant="ghost"
          size="sm"
          aria-label="Configure models"
          title="Configure models"
          className="my-0 h-4 w-4 p-0 text-description-muted opacity-0 transition-opacity hover:enabled:text-foreground group-hover:opacity-100"
          onClick={handleConfigureClick}
        >
          <Cog6ToothIcon className="h-3.5 w-3.5" />
        </Button>
      </div>
    </ListboxOption>
  );
}

function ModelSelect() {
  const dispatch = useAppDispatch();
  const navigate = useNavigate();

  const isInEdit = useAppSelector((store) => store.session.isInEdit);
  const config = useAppSelector((state) => state.config.config);
  const isConfigLoading = useAppSelector((state) => state.config.loading);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const [options, setOptions] = useState<Option[]>([]);
  const [machines, setMachines] = useState<SshMachineRow[]>([]);
  const [machineBusyId, setMachineBusyId] = useState<string>();
  const [machineError, setMachineError] = useState<string>();
  const [sortedOptions, setSortedOptions] = useState<Option[]>([]);
  const { selectedProfile } = useAuth();
  const tinyFont = useFontSize(-4);

  let selectedModel = null;
  let allModels = null;
  if (isInEdit) {
    allModels = config.modelsByRole.edit;
    selectedModel = config.selectedModelByRole.edit;
  }
  if (!selectedModel) {
    selectedModel = config.selectedModelByRole.chat;
  }
  if (!allModels || allModels.length === 0) {
    allModels = config.modelsByRole.chat;
  }

  // Sort so that options without an API key are at the end
  useEffect(() => {
    const alphaSort = [...options].sort((a, b) =>
      a.title.localeCompare(b.title),
    );
    const enabledOptions = alphaSort.filter(
      (option) => option.hasKey !== false,
    );
    const disabledOptions = alphaSort.filter(
      (option) => option.hasKey === false,
    );

    const sorted = [...enabledOptions, ...disabledOptions];

    setSortedOptions(sorted);
  }, [options]);

  useEffect(() => {
    const bridge = sshMachineBridge();
    if (!bridge) return;
    let alive = true;
    const refresh = () =>
      bridge
        .list()
        .then((rows) => {
          if (alive) setMachines(rows);
        })
        .catch(() => undefined);
    void refresh();
    const timer = setInterval(refresh, 2000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, []);

  async function onToggleMachine(machine: SshMachineRow) {
    const bridge = sshMachineBridge();
    if (!bridge) return;
    setMachineBusyId(machine.id);
    setMachineError(undefined);
    try {
      const rows = await bridge.setConnected(
        machine.id,
        machine.state !== "connected",
      );
      setMachines(rows);
    } catch (e) {
      setMachineError(
        `Could not ${machine.state === "connected" ? "disconnect" : "connect"} ${machine.label}: ${e instanceof Error ? e.message : String(e)}`,
      );
    } finally {
      setMachineBusyId(undefined);
    }
  }

  useEffect(() => {
    setOptions(
      allModels
        .filter(
          (model: any) => !model.unavailable && model.model !== "AUTODETECT",
        )
        .map((model) => {
          return {
            value: modelSelectionKey(model),
            title: modelSelectTitle(model),
            provider: model.provider ?? model.underlyingProviderName,
            apiBase: model.apiBase,
            origin: model.origin,
            originName: model.originName,
            hasKey: model.hasKey,
            sourceFile: model.sourceFile,
          };
        }),
    );
  }, [allModels]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        event.key === "'" &&
        isMetaEquivalentKeyPressed(event as any) &&
        !event.shiftKey // To prevent collisions w/ assistant toggle logic
      ) {
        if (!selectedProfile || !options.length) {
          return;
        }

        const direction = event.shiftKey ? -1 : 1;
        const currentIndex = options.findIndex(
          (option) =>
            option.value ===
            (selectedModel ? modelSelectionKey(selectedModel) : undefined),
        );
        let nextIndex = (currentIndex + 1 * direction) % options.length;
        if (nextIndex < 0) nextIndex = options.length - 1;
        const newModelTitle = options[nextIndex].value;

        void dispatch(
          updateSelectedModelByRole({
            selectedProfile,
            role: "chat",
            modelTitle: newModelTitle,
          }),
        );
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [options, selectedModel]);

  function onClickAddModel(e: MouseEvent) {
    e.stopPropagation();
    e.preventDefault();

    closeDropDown(buttonRef.current);

    dispatch(setShowDialog(true));
    dispatch(
      setDialogMessage(
        <AddModelForm
          onDone={() => {
            dispatch(setShowDialog(false));
          }}
        />,
      ),
    );
  }

  function onClickConfigureModels(e: React.MouseEvent) {
    e.stopPropagation();
    e.preventDefault();

    closeDropDown(buttonRef.current);

    navigate(CONFIG_ROUTES.MODELS);
  }

  const hasNoModels = allModels?.length === 0;
  const selectedTitle = modelSelectTitle(selectedModel) || "Select model";

  return (
    <Listbox
      onChange={async (val: string) => {
        if (selectedModel && val === modelSelectionKey(selectedModel)) return;
        void dispatch(
          updateSelectedModelByRole({
            selectedProfile,
            role: isInEdit ? "edit" : "chat",
            modelTitle: val,
          }),
        );
      }}
    >
      <div className="relative flex min-w-0" title={selectedTitle}>
        <ListboxButton
          data-testid="model-select-button"
          ref={buttonRef}
          aria-label={`Select model: ${selectedTitle}`}
          className="min-w-0 gap-1 border-none text-foreground"
        >
          {selectedModel && (
            <ModelLocationBadge
              provider={
                selectedModel.provider ?? selectedModel.underlyingProviderName
              }
              apiBase={selectedModel.apiBase}
              modelTitle={selectedTitle}
              origin={selectedModel.origin}
              originName={selectedModel.originName}
            />
          )}
          <span className="truncate">{selectedTitle}</span>
          <ChevronDownIcon
            className="hidden h-2 w-2 flex-shrink-0 hover:brightness-110 min-[200px]:flex"
            aria-hidden="true"
          />
        </ListboxButton>
        <ListboxOptions className="max-w-[min(400px,95vw)]">
          <div className="flex items-center justify-between px-1.5 py-1">
            <span className="text-xs font-medium text-description">Models</span>
            <div className="flex items-center gap-0.5">
              <Button
                onClick={(e) => {
                  e.stopPropagation();
                  onClickConfigureModels(e);
                }}
                variant="ghost"
                size="sm"
                aria-label="Configure models"
                title="Configure models"
                className="my-0 h-5 w-5 p-0"
              >
                <Cog6ToothIcon className="h-3.5 w-3.5 text-description" />
              </Button>
            </div>
          </div>

          <SshMachineRows
            machines={machines}
            busyId={machineBusyId}
            error={machineError}
            onToggle={onToggleMachine}
          />
          <div className="no-scrollbar max-h-[300px] overflow-y-auto">
            {isConfigLoading ? (
              <div className="flex items-center gap-2 px-2 pb-2 pt-1 text-xs text-description">
                <ArrowPathIcon className="h-3 w-3 animate-spin-slow" />
                <span>Loading config</span>
              </div>
            ) : hasNoModels ? (
              <div className="px-2 py-4 text-center text-sm text-description-muted">
                No models configured
              </div>
            ) : (
              sortedOptions.map((option, idx) => (
                <ModelOption
                  option={option}
                  idx={idx}
                  key={idx}
                  showMissingApiKeyMsg={option.hasKey === false}
                  isSelected={
                    !!selectedModel &&
                    option.value === modelSelectionKey(selectedModel)
                  }
                />
              ))
            )}
          </div>

          {!isConfigLoading && (
            <>
              <Divider className="!mb-0" />
              <ListboxOption
                key={options.length}
                onClick={onClickAddModel}
                value={"addModel" as any}
                fontSizeModifier={-2}
                className="px-2 py-2"
              >
                <span className="flex flex-row items-center text-2xs text-description">
                  <PlusIcon className="mr-1.5 h-3.5 w-3.5" />
                  Add Chat model
                </span>
              </ListboxOption>

              <Divider className="!my-0" />
              <div className="flex items-center justify-start p-2 text-description">
                <span className="block" style={{ fontSize: tinyFont }}>
                  <code>{getMetaKeyLabel()}'</code> to toggle model
                </span>
              </div>
            </>
          )}
        </ListboxOptions>
      </div>
    </Listbox>
  );
}

export default ModelSelect;
