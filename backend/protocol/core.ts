import type { ToCoreFromIdeOrWebviewProtocol as WireProtocol } from "@continuedev/shared/protocol/core";
import type { RangeInFileWithNextEditInfo } from "../index";
import type {
  BrowserAuditAppendInput,
  DurableBrowserAuditEntry,
} from "@continuedev/shared/contracts/audit";

export {
  OnboardingModes,
  type ListHistoryOptions,
} from "@continuedev/shared/protocol/core";

export type BackendProtocol = {
  // Main-process SecretStore injection into the engine env. Sent only
  // by desktop main; renderer-originated secrets/* messages are dropped
  // in main; it is not part of the webview-to-core protocol.
  "secrets/setEnv": [{ name: string; value: string }, void];
  "browser/audit": [BrowserAuditAppendInput, DurableBrowserAuditEntry];
  "files/smallEdit": [{ actions: RangeInFileWithNextEditInfo[] }, void];
};

export type ToCoreFromIdeOrWebviewProtocol = WireProtocol & BackendProtocol;
