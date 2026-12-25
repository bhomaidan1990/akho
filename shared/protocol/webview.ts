import type { ConfigResult } from "../config/yaml-schema/browser";
import type {
  BrowserSerializedContinueConfig,
  IndexingProgressUpdate,
} from "../index";
import type { ProfileDescription } from "../contracts/profile";
import type { WebReaderStatus } from "../contracts/webReader";

export type ToWebviewFromIdeOrCoreProtocol = {
  configUpdate: [
    {
      result: ConfigResult<BrowserSerializedContinueConfig>;
      profileId: string | null;
      profiles: ProfileDescription[];
    },
    void,
  ];
  indexProgress: [IndexingProgressUpdate, void]; // Codebase
  didCloseFiles: [{ uris: string[] }, void];
  setTTSActive: [boolean, void];
  ttsUnavailable: [{ message: string }, void];
  toolCallPartialOutput: [{ toolCallId: string; contextItems: any[] }, void];
  "webReader/status": [WebReaderStatus, void];
};
