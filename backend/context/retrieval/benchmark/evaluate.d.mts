export interface RetrievalBenchmarkCase {
  query?: string;
  commit?: string;
  taskType?: string;
  expectedPaths: string[];
  baselinePaths: string[];
  selectedPaths: string[];
  baselineTaskSuccess?: boolean;
  listwiseTaskSuccess?: boolean;
}

export interface RetrievalBenchmarkSummary {
  hits: number;
  hitRate: number;
  recall: number;
  mrr: number;
}

export interface RetrievalTaskSuccessSummary {
  evaluated: number;
  successes: number;
  rate: number | null;
}

export interface RetrievalBenchmarkResult {
  queries: number;
  k: number;
  baseline: RetrievalBenchmarkSummary;
  listwise: RetrievalBenchmarkSummary;
  delta: {
    hits: number;
    hitRate: number;
    recall: number;
    mrr: number;
  };
  perTaskType: Record<
    string,
    {
      queries: number;
      baseline: RetrievalBenchmarkSummary;
      listwise: RetrievalBenchmarkSummary;
      delta: RetrievalBenchmarkResult["delta"];
    }
  >;
  downstreamTaskSuccess: {
    baseline: RetrievalTaskSuccessSummary;
    listwise: RetrievalTaskSuccessSummary;
    deltaRate: number | null;
  };
}

export function evaluateRetrievalCases(
  cases: RetrievalBenchmarkCase[],
  k?: number,
): RetrievalBenchmarkResult;
