import {
  GlobeAltIcon,
  LockClosedIcon,
  ShieldCheckIcon,
  SparklesIcon,
} from "@heroicons/react/24/outline";
import {
  SharedConfigSchema,
  modifyAnyConfigWithSharedConfig,
} from "@continuedev/shared/config/sharedConfig";
import { useContext } from "react";
import { IdeMessengerContext } from "../../../context/IdeMessenger";
import { useAppDispatch, useAppSelector } from "../../../redux/hooks";
import { updateConfig } from "../../../redux/slices/configSlice";
import { ConfigHeader } from "../components/ConfigHeader";
import { WebReaderCard } from "./WebReaderCard";

type WebSearchPreset = NonNullable<SharedConfigSchema["webSearchPreset"]>;

const ENGINES: {
  id: WebSearchPreset;
  name: string;
  summary: string;
  needs: string;
  Icon: typeof GlobeAltIcon;
  iconTile: string;
  sources: string[];
}[] = [
  {
    id: "exa",
    name: "Exa",
    summary: "AI search service, ready to use",
    needs: "No setup or key needed",
    Icon: SparklesIcon,
    iconTile: "bg-violet-500/15 text-violet-400",
    sources: ["Exa"],
  },
  {
    id: "ddgs",
    name: "DDGS",
    summary: "Several engines through your ddgs tool",
    needs: "Needs ddgs installed",
    Icon: GlobeAltIcon,
    iconTile: "bg-sky-500/15 text-sky-400",
    sources: ["DuckDuckGo", "Brave", "Wikipedia"],
  },
  {
    id: "ddgs-duckduckgo",
    name: "DuckDuckGo only",
    summary: "Privacy focused, one engine through ddgs",
    needs: "Needs ddgs installed",
    Icon: ShieldCheckIcon,
    iconTile: "bg-orange-500/15 text-orange-400",
    sources: ["DuckDuckGo"],
  },
];

export function WebSearchSection() {
  const dispatch = useAppDispatch();
  const ideMessenger = useContext(IdeMessengerContext);
  const config = useAppSelector((state) => state.config.config);
  const selected = config.experimental?.webSearchPreset ?? "exa";

  const choose = (preset: WebSearchPreset) => {
    const update: SharedConfigSchema = { webSearchPreset: preset };
    dispatch(updateConfig(modifyAnyConfigWithSharedConfig(config, update)));
    ideMessenger.post("config/updateSharedConfig", update);
  };

  return (
    <div className="mb-4 flex flex-col gap-5 text-sm">
      <ConfigHeader
        title="Web search"
        subtext="The engine behind the Search Web tool and @web."
        className="mb-0"
      />

      <div
        role="radiogroup"
        aria-label="Search engine"
        aria-describedby="web-search-help"
        className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,12rem),1fr))] gap-2"
      >
        {ENGINES.map((engine) => {
          const checked = selected === engine.id;
          return (
            <label
              key={engine.id}
              className={`flex cursor-pointer flex-col gap-2 rounded-default border border-solid p-3 ${checked ? "border-accent bg-list-active text-list-active-foreground ring-1 ring-accent" : "border-border bg-input text-input-foreground hover:bg-list-hover"}`}
            >
              <span className="flex items-center gap-2.5">
                <span
                  className={`flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-md ${engine.iconTile}`}
                >
                  <engine.Icon className="h-5 w-5" />
                </span>
                <span className="min-w-0 flex-1">
                  <span
                    id={`web-search-${engine.id}`}
                    className="block font-semibold"
                  >
                    {engine.name}
                  </span>
                  <span className="block text-xs text-description">
                    {engine.summary}
                  </span>
                </span>
                <input
                  className="m-0 h-4 w-4 shrink-0 accent-primary"
                  type="radio"
                  name="web-search-engine"
                  checked={checked}
                  onChange={() => choose(engine.id)}
                  aria-labelledby={`web-search-${engine.id}`}
                />
              </span>
              <span className="flex flex-wrap gap-1">
                {engine.sources.map((source) => (
                  <span
                    key={source}
                    className="rounded-full border border-solid border-border bg-background px-2 py-px text-2xs text-description"
                  >
                    {source}
                  </span>
                ))}
              </span>
              <span className="text-2xs text-description-muted">
                {engine.needs}
              </span>
            </label>
          );
        })}
      </div>

      <div className="flex gap-2.5 rounded-default border border-solid border-border bg-input px-3 py-2.5">
        <LockClosedIcon className="mt-0.5 h-4 w-4 flex-shrink-0 text-description" />
        <p
          id="web-search-help"
          className="m-0 break-words text-xs text-description"
        >
          Queries leave this device. Explicit @web parameters and environment
          variables override this choice. If an engine is unavailable, DDGS may
          send your query to other engines before the app can detect the switch
          and discard the results. For DDGS, install ddgs on PATH or set
          CONTINUE_DDGS_COMMAND to its absolute path before starting the app.
        </p>
      </div>

      <WebReaderCard />
    </div>
  );
}
