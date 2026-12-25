import {
  ArrowLeftIcon,
  BookmarkIcon,
  ChartBarIcon,
  CircleStackIcon,
  Cog6ToothIcon,
  CubeIcon,
  DocumentIcon,
  GlobeAltIcon,
  PencilIcon,
  ShieldCheckIcon,
  QuestionMarkCircleIcon,
  ServerStackIcon,
  WrenchScrewdriverIcon,
} from "@heroicons/react/24/outline";
import { ConfigSection } from "./components/ConfigSection";
import { ConfigsSection } from "./sections/ConfigsSection";
import { HelpSection } from "./sections/HelpSection";
import { IndexingSettingsSection } from "./sections/IndexingSettingsSection";
import { McpSection } from "./sections/McpSection";
import { MemorySection } from "./sections/MemorySection";
import { ModelsSection } from "./sections/ModelsSection";
import { DiagnosticsSection } from "./sections/DiagnosticsSection";
import { PermissionsSection } from "./sections/PermissionsSection";
import { ProvidersSection } from "./sections/providers/ProvidersSection";
import { RulesSection } from "./sections/RulesSection";
import { ToolsSection } from "./sections/ToolsSection";
import { UserSettingsSection } from "./sections/UserSettingsSection";
import { WebSearchSection } from "./sections/WebSearchSection";

interface TabOption {
  id: string;
  label: string;
  component: React.ReactNode;
  icon: React.ReactNode;
}

interface TabSection {
  id: string;
  tabs: TabOption[];
  showTopDivider?: boolean;
  showBottomDivider?: boolean;
  className?: string;
}

export const topTabSections: TabSection[] = [
  {
    id: "top",
    tabs: [
      {
        id: "back",
        label: "Back",
        component: <div />,
        icon: <ArrowLeftIcon className="h-3 w-3 flex-shrink-0 xs:h-4 xs:w-4" />,
      },
    ],
  },
  {
    id: "blocks",
    showTopDivider: true,
    tabs: [
      {
        id: "models",
        label: "Models",
        component: (
          <ConfigSection>
            <ModelsSection />
          </ConfigSection>
        ),
        icon: <CubeIcon className="h-3 w-3 flex-shrink-0 xs:h-4 xs:w-4" />,
      },
      {
        id: "providers",
        label: "Providers",
        component: (
          <ConfigSection>
            <ProvidersSection />
          </ConfigSection>
        ),
        icon: <ChartBarIcon className="h-3 w-3 flex-shrink-0 xs:h-4 xs:w-4" />,
      },
      {
        id: "rules",
        label: "Rules",
        component: (
          <ConfigSection>
            <RulesSection />
          </ConfigSection>
        ),
        icon: <PencilIcon className="h-3 w-3 flex-shrink-0 xs:h-4 xs:w-4" />,
      },
      {
        id: "tools",
        label: "Tools",
        component: (
          <ConfigSection>
            <ToolsSection />
          </ConfigSection>
        ),
        icon: (
          <WrenchScrewdriverIcon className="h-3 w-3 flex-shrink-0 xs:h-4 xs:w-4" />
        ),
      },
      {
        id: "websearch",
        label: "Web search",
        component: (
          <ConfigSection>
            <WebSearchSection />
          </ConfigSection>
        ),
        icon: <GlobeAltIcon className="h-3 w-3 flex-shrink-0 xs:h-4 xs:w-4" />,
      },
      {
        id: "mcp",
        label: "MCP Servers",
        component: (
          <ConfigSection>
            <McpSection />
          </ConfigSection>
        ),
        icon: (
          <ServerStackIcon className="h-3 w-3 flex-shrink-0 xs:h-4 xs:w-4" />
        ),
      },
      {
        id: "memory",
        label: "Memory",
        component: (
          <ConfigSection>
            <MemorySection />
          </ConfigSection>
        ),
        icon: <BookmarkIcon className="h-3 w-3 flex-shrink-0 xs:h-4 xs:w-4" />,
      },
      {
        id: "diagnostics",
        label: "Diagnostics",
        component: (
          <ConfigSection>
            <DiagnosticsSection />
          </ConfigSection>
        ),
        icon: <ChartBarIcon className="h-3 w-3 flex-shrink-0 xs:h-4 xs:w-4" />,
      },
      {
        id: "permissions",
        label: "Permissions",
        component: (
          <ConfigSection>
            <PermissionsSection />
          </ConfigSection>
        ),
        icon: (
          <ShieldCheckIcon className="h-3 w-3 flex-shrink-0 xs:h-4 xs:w-4" />
        ),
      },
    ],
  },
  {
    id: "agents-orgs",
    showTopDivider: true,
    tabs: [
      {
        id: "configs",
        label: "Configs",
        component: (
          <ConfigSection>
            <ConfigsSection />
          </ConfigSection>
        ),
        icon: <DocumentIcon className="h-3 w-3 flex-shrink-0 xs:h-4 xs:w-4" />,
      },
    ],
  },
  {
    id: "indexing",
    showTopDivider: true,
    tabs: [
      {
        id: "indexing",
        label: "Indexing",
        component: (
          <ConfigSection>
            <IndexingSettingsSection />
          </ConfigSection>
        ),
        icon: (
          <CircleStackIcon className="h-3 w-3 flex-shrink-0 xs:h-4 xs:w-4" />
        ),
      },
    ],
  },
];

export const bottomTabSections: TabSection[] = [
  {
    id: "bottom",
    tabs: [
      {
        id: "settings",
        label: "Settings",
        component: (
          <ConfigSection>
            <UserSettingsSection />
          </ConfigSection>
        ),
        icon: <Cog6ToothIcon className="h-3 w-3 flex-shrink-0 xs:h-4 xs:w-4" />,
      },
      {
        id: "help",
        label: "Help",
        component: (
          <ConfigSection>
            <HelpSection />
          </ConfigSection>
        ),
        icon: (
          <QuestionMarkCircleIcon className="h-3 w-3 flex-shrink-0 xs:h-4 xs:w-4" />
        ),
      },
    ],
  },
];

export const getAllTabs = (): TabOption[] => {
  return [...topTabSections, ...bottomTabSections].flatMap(
    (section) => section.tabs,
  );
};
