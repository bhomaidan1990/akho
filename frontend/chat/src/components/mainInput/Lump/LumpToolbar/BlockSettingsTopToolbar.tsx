import {
  ExclamationTriangleIcon,
  FolderIcon,
} from "@heroicons/react/24/outline";
import { getUriPathBasename } from "@continuedev/shared/util/uri";
import { useContext, useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { IdeMessengerContext } from "../../../../context/IdeMessenger";
import { useAppSelector } from "../../../../redux/hooks";
import { CONFIG_ROUTES } from "../../../../util/navigation";
import { ToolTip } from "../../../gui/Tooltip";

export function BlockSettingsTopToolbar() {
  const navigate = useNavigate();
  const ideMessenger = useContext(IdeMessengerContext);
  const configError = useAppSelector((store) => store.config.configError);
  const hasActionableConfigError = configError?.some(
    (error) => error.severity !== "info",
  );
  const [workspaceDirs, setWorkspaceDirs] = useState<string[]>([]);

  useEffect(() => {
    void ideMessenger.ide.getWorkspaceDirs().then(setWorkspaceDirs);
  }, [ideMessenger]);

  return (
    <div className="flex flex-1 items-center gap-1.5">
      {hasActionableConfigError && (
        <ToolTip delayShow={700} content="View configuration errors">
          <button
            type="button"
            onClick={() => navigate(CONFIG_ROUTES.CONFIGS)}
            data-testid="block-settings-toolbar-icon-error"
            className="flex cursor-pointer items-center rounded-full border-none bg-transparent px-1.5 py-1"
          >
            <ExclamationTriangleIcon
              className="h-[13px] w-[13px] flex-shrink-0 text-warning"
              aria-hidden="true"
            />
          </button>
        </ToolTip>
      )}
      {workspaceDirs.map((dir) => (
        <ToolTip key={dir} content={`Agent can read the whole folder: ${dir}`}>
          <span
            data-testid="workspace-folder-chip"
            className="flex min-w-0 items-center gap-1 rounded border border-solid border-command-border px-1.5 py-0.5 text-2xs text-description"
          >
            <FolderIcon className="h-3 w-3 flex-shrink-0" aria-hidden="true" />
            <span className="truncate">{getUriPathBasename(dir)}</span>
          </span>
        </ToolTip>
      ))}
    </div>
  );
}
