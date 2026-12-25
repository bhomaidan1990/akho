import { modifyAnyConfigWithSharedConfig } from "@continuedev/shared/config/sharedConfig";
import { useContext } from "react";
import { Card, Divider } from "../../../components/ui";
import { IdeMessengerContext } from "../../../context/IdeMessenger";
import { useAppDispatch, useAppSelector } from "../../../redux/hooks";
import { updateConfig } from "../../../redux/slices/configSlice";
import { ConfigHeader } from "../components/ConfigHeader";
import { UserSetting } from "../components/UserSetting";
import IndexingProgress from "../features/indexing";
import { DocsSection } from "./DocsSection";

export function IndexingSettingsSection() {
  const dispatch = useAppDispatch();
  const ideMessenger = useContext(IdeMessengerContext);
  const config = useAppSelector((state) => state.config.config);
  const embed = config.selectedModelByRole.embed;

  function setIndexing(enabled: boolean) {
    const sharedConfig = { disableIndexing: !enabled };
    const updatedConfig = modifyAnyConfigWithSharedConfig(config, sharedConfig);
    dispatch(updateConfig(updatedConfig));
    ideMessenger.post("config/updateSharedConfig", sharedConfig);
  }

  return (
    <>
      <ConfigHeader title="Codebase search" />
      <div className="space-y-8">
        <Card>
          <div className="space-y-4 py-2">
            <UserSetting
              title="Enable indexing"
              type="toggle"
              description={
                <div className="mt-1 text-sm leading-relaxed text-foreground">
                  {config.disableIndexing
                    ? "@codebase and @folder search files directly by keyword. No index or embedding model is needed."
                    : "Build a local full-text index for @codebase and @folder. Large workspaces may take time and disk space."}
                </div>
              }
              value={!config.disableIndexing}
              onChange={setIndexing}
            />
            {!config.disableIndexing && (
              <>
                <Divider />
                <div className="break-words text-sm leading-relaxed">
                  {config.experimental?.codebaseToolCallingOnly
                    ? "Tool-only retrieval is selected in User Settings."
                    : embed
                      ? `Semantic search model: ${embed.model || embed.title}`
                      : "Add an embedding model in Models to also search by meaning."}
                  <div>
                    Live keyword search runs when retrieval finds no matches.
                  </div>
                </div>
                <IndexingProgress />
              </>
            )}
          </div>
        </Card>
        <DocsSection />
      </div>
    </>
  );
}
