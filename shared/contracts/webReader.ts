export interface WebReaderStatus {
  hasKey: boolean;
  mode: "paid" | "free";
  creditsLeft?: number;
  error?: string;
}
