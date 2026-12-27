import { expect, test } from "vitest";

import { SUBAGENT_PHASE_A_LIMITS } from "@continuedev/shared/subagents/workerResult";
import { BuiltInToolNames } from "@continuedev/shared/tools/builtIn";

import { getConfigDependentToolDefinitions } from "./index";

const baseParams = {
  rules: [],
  enableExperimentalTools: false,
  isRemote: false,
  modelName: "",
  ide: {} as never,
};

test("delegate_research is not advertised when the Phase A flag is off", async () => {
  for (const enableSubagentsPhaseA of [undefined, false]) {
    const tools = await getConfigDependentToolDefinitions({
      ...baseParams,
      enableSubagentsPhaseA,
    });
    expect(
      tools.find(
        (tool) => tool?.function?.name === BuiltInToolNames.DelegateResearch,
      ),
    ).toBeUndefined();
  }
});

test("delegate_research is advertised once when the flag is on, within the parent overhead budget", async () => {
  const tools = await getConfigDependentToolDefinitions({
    ...baseParams,
    enableSubagentsPhaseA: true,
  });
  const matches = tools.filter(
    (tool) => tool?.function?.name === BuiltInToolNames.DelegateResearch,
  );
  expect(matches).toHaveLength(1);
  const tool = matches[0];
  expect(tool.readonly).toBe(true);
  // Parent overhead: serialized schema at roughly 4 chars per token
  // must stay inside the Phase A budget. Flag off cost is zero,
  // proven by the test above.
  const approxTokens = Math.ceil(JSON.stringify(tool.function).length / 4);
  expect(approxTokens).toBeLessThanOrEqual(
    SUBAGENT_PHASE_A_LIMITS.parentOverheadTokenBudget,
  );
});

test("delegate_write is not advertised when Phase B flag is off, advertised once when on", async () => {
  for (const enableSubagentsPhaseB of [undefined, false]) {
    const tools = await getConfigDependentToolDefinitions({
      ...baseParams,
      enableSubagentsPhaseB,
    });
    expect(
      tools.find(
        (tool) => tool?.function?.name === BuiltInToolNames.DelegateWrite,
      ),
    ).toBeUndefined();
  }
  const tools = await getConfigDependentToolDefinitions({
    ...baseParams,
    enableSubagentsPhaseB: true,
  });
  expect(
    tools.filter(
      (tool) => tool?.function?.name === BuiltInToolNames.DelegateWrite,
    ),
  ).toHaveLength(1);
});

// Phase B gating covered above.

test("parseDelegateTasks accepts escaped-quote arg strings from small models", async () => {
  const { parseDelegateTasks } =
    await import("./implementations/delegateResearch");
  const raw = '[{\\"title\\":\\"Add\\",\\"prompt\\":\\"Do it\\"}]';
  expect(parseDelegateTasks({ tasks: raw })).toHaveLength(1);
});

test("delegate_status only advertised with Phase C plus Phase A or B", async () => {
  const off = await getConfigDependentToolDefinitions({
    ...baseParams,
    enableSubagentsPhaseA: true,
  });
  expect(
    off.find((t) => t?.function?.name === BuiltInToolNames.DelegateStatus),
  ).toBeUndefined();
  const on = await getConfigDependentToolDefinitions({
    ...baseParams,
    enableSubagentsPhaseA: true,
    enableSubagentsPhaseC: true,
  });
  expect(
    on.filter((t) => t?.function?.name === BuiltInToolNames.DelegateStatus),
  ).toHaveLength(1);
});

test("delegate_status is also advertised for write-only asynchronous runs", async () => {
  const tools = await getConfigDependentToolDefinitions({
    ...baseParams,
    enableSubagentsPhaseB: true,
    enableSubagentsPhaseC: true,
  });
  expect(
    tools.filter(
      (tool) => tool?.function?.name === BuiltInToolNames.DelegateStatus,
    ),
  ).toHaveLength(1);
});

test("delegate_status permission: inspect read-only, cancel and retry require permission", async () => {
  const { delegateStatusTool } =
    await import("@continuedev/shared/tools/definitions/delegateStatus");
  expect(delegateStatusTool.readonly).toBe(false);
  expect(delegateStatusTool.defaultToolPolicy).toBe("allowedWithPermission");
  const evaluate = delegateStatusTool.evaluateToolCallPolicy!;
  expect(evaluate("allowedWithPermission", { action: "inspect" })).toBe(
    "allowedWithoutPermission",
  );
  expect(evaluate("allowedWithPermission", { action: "list" })).toBe(
    "allowedWithoutPermission",
  );
  expect(evaluate("allowedWithPermission", {})).toBe(
    "allowedWithoutPermission",
  );
  expect(evaluate("allowedWithoutPermission", { action: "cancel" })).toBe(
    "allowedWithPermission",
  );
  expect(evaluate("allowedWithoutPermission", { action: "retry" })).toBe(
    "allowedWithPermission",
  );
  expect(evaluate("disabled", { action: "inspect" })).toBe("disabled");
});

test("delegate_status impl explains missing run-control prerequisites", async () => {
  const { delegateStatusImpl } =
    await import("./implementations/delegateStatus");
  for (const action of ["inspect", "list", "cancel", "retry"]) {
    await expect(
      delegateStatusImpl({ action, runRef: "x" }, {
        config: { experimental: {} },
      } as never),
    ).rejects.toThrow(
      /Run inspection, cancellation, and retry controls are off/,
    );
  }
});
