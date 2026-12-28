import type { WebSearchEngineId } from "@continuedev/shared/webSearch/engines";
import crawl4aiIcon from "../assets/web-search/crawl4ai.svg";
import duckduckgoIcon from "../assets/web-search/duckduckgo.svg";
import exaIcon from "../assets/web-search/exa.svg";

// Official engine icons fetched from exa.ai, duckduckgo.com and
// crawl4ai.com. DDGS publishes no official icon, so it uses a D monogram.
const ENGINE_ICONS: Partial<Record<WebSearchEngineId, string>> = {
  exa: exaIcon,
  "ddgs-duckduckgo": duckduckgoIcon,
  crawl4ai: crawl4aiIcon,
};

export function WebSearchEngineIcon({
  id,
  size = "h-9 w-9",
}: {
  id: WebSearchEngineId;
  size?: string;
}) {
  const icon = ENGINE_ICONS[id];
  if (!icon) {
    return (
      <span
        aria-hidden="true"
        className={`flex ${size} flex-shrink-0 items-center justify-center rounded-md bg-[#12312b] text-[11px] font-bold text-[#2fbf8f]`}
      >
        D
      </span>
    );
  }
  return (
    <img
      src={icon}
      alt=""
      aria-hidden="true"
      className={`${size} flex-shrink-0 rounded-md object-contain`}
    />
  );
}
