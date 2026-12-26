import type { WebReaderMode } from "../webSearch/engines";

export interface WebReaderStatus {
  hasKey: boolean;
  mode: "paid" | "free";
  preference?: WebReaderMode;
  creditsLeft?: number;
  error?: string;
}
