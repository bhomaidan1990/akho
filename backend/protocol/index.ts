import type {
  FromIdeProtocol as FromIde,
  ToCoreProtocol as ToCore,
} from "@continuedev/shared/protocol";
import type { BackendProtocol } from "./core";

export type {
  FromWebviewProtocol,
  IProtocol,
  ToIdeProtocol,
  ToWebviewProtocol,
  FromCoreProtocol,
} from "@continuedev/shared/protocol";

export type FromIdeProtocol = FromIde & BackendProtocol;
export type ToCoreProtocol = ToCore & BackendProtocol;
