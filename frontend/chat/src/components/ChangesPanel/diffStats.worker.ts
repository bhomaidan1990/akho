import { computeDiffSummary } from "./diffStats";

interface DiffRequest {
  requestId: number;
  transactionId: string;
  revision: string;
  original: string;
  modified: string;
}

interface DiffResponse {
  requestId: number;
  transactionId: string;
  revision: string;
  result: ReturnType<typeof computeDiffSummary>;
}

const workerScope = self as unknown as {
  onmessage: ((event: MessageEvent<DiffRequest>) => void) | null;
  postMessage(message: DiffResponse): void;
};

workerScope.onmessage = ({ data }) => {
  const { requestId, transactionId, revision, original, modified } = data;
  workerScope.postMessage({
    requestId,
    transactionId,
    revision,
    result: computeDiffSummary(original, modified),
  });
};
