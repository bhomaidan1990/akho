import { DEFAULT_AGENT_SYSTEM_MESSAGE } from "@continuedev/shared/llm/defaultSystemMessages";
import { BuiltInToolNames } from "@continuedev/shared/tools/builtIn";
import { matchesArgPattern } from "@continuedev/shared/tools/permissions/permissionModes";
import { renderChatMessage } from "@continuedev/shared/util/messageContent";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { cpus, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Provider } from "react-redux";
import { MemoryRouter } from "react-router-dom";

import { PlanPanel } from "../src/components/PlanPanel/PlanPanel";
import {
  IdeMessenger,
  IdeMessengerProvider,
} from "../src/context/IdeMessenger";
import ParallelListeners from "../src/hooks/ParallelListeners";
import { selectSelectedChatModel } from "../src/redux/slices/configSlice";
import { setMode } from "../src/redux/slices/sessionSlice";
import { setToolPolicy } from "../src/redux/slices/uiSlice";
import { setupStore } from "../src/redux/store";
import { callToolById } from "../src/redux/thunks/callToolById";
import { cancelStream } from "../src/redux/thunks/cancelStream";
import { cancelToolCallThunk } from "../src/redux/thunks/cancelToolCall";
import { streamResponseThunk } from "../src/redux/thunks/streamResponse";
import { getTerminalCommand } from "../src/util/toolCallState";
import { AST_GREP_HINT, isAstGrepSearch } from "./astGrep";
import { startEngine } from "./engine";
import { buildRawPrompt, parseFileBlocks } from "./raw";
import {
  readClaim,
  renderComparison,
  renderReport,
  RunResult,
  SavedResults,
} from "./report";
import { BenchmarkTask, gradeTask, tasks, writeFiles } from "./tasks";

const env = process.env;
const provider = env.BENCHMARK_PROVIDER ?? "ollama";
const model = env.BENCHMARK_MODEL ?? "lfm3-vl:latest";
const repeats = Number(env.BENCHMARK_REPEATS ?? 3);
const contextLength = Number(env.BENCHMARK_CONTEXT_LENGTH ?? 32768);
const timeoutSeconds = Number(env.BENCHMARK_TIMEOUT_SECONDS ?? 300);
const modes = (env.BENCHMARK_MODES ?? "raw,agent,plan").split(",");
const leanRules = env.BENCHMARK_LEAN_RULES !== "off";
const astGrep = env.BENCHMARK_AST_GREP === "on";
const selectedTasks = env.BENCHMARK_TASKS?.split(",");
const outputDir = resolve(
  import.meta.dirname,
  "../../../artifacts/agent-benchmark",
  new Date().toISOString().replaceAll(":", "-"),
);

const CLAIM_REQUEST =
  "\n\nWhen you stop, end your last message with the line DONE if the task is complete, or NOT DONE if it is not.";
const autoAcceptedTools = [
  BuiltInToolNames.EditExistingFile,
  BuiltInToolNames.SingleFindAndReplace,
  BuiltInToolNames.MultiEdit,
  BuiltInToolNames.CreateNewFile,
  BuiltInToolNames.RenameFile,
];
const allowedCommands = ["node --test", "npm test"];

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const git = (dir: string, ...args: string[]) =>
  execFileSync(
    "git",
    ["-c", "user.name=benchmark", "-c", "user.email=b@localhost", ...args],
    { cwd: dir, encoding: "utf8" },
  );

function countChangedLines(dir: string): number {
  git(dir, "add", "-A");
  return git(dir, "diff", "--cached", "--numstat")
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => line.split("\t").slice(0, 2))
    .reduce((sum, count) => sum + (Number(count) || 0), 0);
}

function writeConfig(globalDir: string) {
  writeFileSync(
    join(globalDir, "config.yaml"),
    JSON.stringify({
      name: "benchmark",
      version: "0.0.1",
      schema: "v1",
      models: [
        {
          name: "benchmark",
          provider,
          model,
          roles: ["chat"],
          capabilities: ["tool_use", "image_input"],
          defaultCompletionOptions: { contextLength },
          ...(env.BENCHMARK_API_KEY && { apiKey: env.BENCHMARK_API_KEY }),
          ...(!leanRules && {
            chatOptions: {
              baseAgentSystemMessage: DEFAULT_AGENT_SYSTEM_MESSAGE,
            },
          }),
        },
      ],
    }),
    { mode: 0o600 },
  );
}

async function askRaw(
  messenger: IdeMessenger,
  title: string,
  task: BenchmarkTask,
): Promise<{ reply: string; stop: string }> {
  const abort = AbortSignal.timeout(timeoutSeconds * 1000);
  const text = buildRawPrompt(task) + CLAIM_REQUEST;
  let reply = "";
  try {
    const stream = messenger.llmStreamChat(
      {
        title,
        completionOptions: {},
        messages: [
          {
            role: "user",
            content: task.image
              ? [
                  { type: "text", text },
                  { type: "imageUrl", imageUrl: { url: task.image } },
                ]
              : text,
          },
        ],
      },
      abort,
    );
    for await (const chunks of stream) {
      for (const chunk of chunks) {
        if (chunk.role === "assistant") reply += renderChatMessage(chunk);
      }
    }
  } catch (error) {
    if (!abort.aborted) {
      return { reply, stop: `error: ${String(error).split("\n")[0]}` };
    }
  }
  return { reply, stop: abort.aborted ? "timeout" : "finished" };
}

async function runTask(
  task: BenchmarkTask,
  mode: string,
  repeat: number,
): Promise<RunResult> {
  const root = mkdtempSync(join(tmpdir(), "continue-benchmark-"));
  const workspace = join(root, "workspace");
  const globalDir = join(root, "global");
  mkdirSync(workspace);
  mkdirSync(globalDir);
  writeFiles(workspace, task.files);
  git(workspace, "init", "-q", "-b", "main");
  git(workspace, "add", "-A");
  git(workspace, "commit", "-qm", "start");
  writeConfig(globalDir);
  localStorage.clear();

  const engine = startEngine(workspace, globalDir);
  try {
    const messenger = new IdeMessenger();
    const store = setupStore({ ideMessenger: messenger });
    render(
      <Provider store={store}>
        <IdeMessengerProvider messenger={messenger}>
          <ParallelListeners />
          <MemoryRouter>
            <PlanPanel />
          </MemoryRouter>
        </IdeMessengerProvider>
      </Provider>,
    );
    const waitFor = async (ready: () => unknown, deadline: number) => {
      while (!ready()) {
        engine.assertRunning();
        if (Date.now() > deadline) return false;
        await sleep(50);
      }
      return true;
    };
    const configured = await messenger.request("config/updateSharedConfig", {
      allowAnonymousTelemetry: false,
      disableSessionTitles: true,
      continueAfterToolRejection: true,
    });
    if (configured.status === "error") throw new Error(configured.error);
    if (
      !(await waitFor(
        () =>
          selectSelectedChatModel(store.getState()) &&
          store.getState().config.config.ui?.continueAfterToolRejection &&
          engine.configIsStable(),
        Date.now() + 60_000,
      ))
    ) {
      throw new Error("The engine did not load the benchmark settings.");
    }

    for (const toolName of autoAcceptedTools) {
      store.dispatch(
        setToolPolicy({ toolName, policy: "allowedWithoutPermission" }),
      );
    }
    if (mode !== "raw") {
      store.dispatch(setMode(mode as "agent" | "plan"));
    }

    const started = Date.now();
    const deadline = started + timeoutSeconds * 1000;
    let deniedCalls = 0;
    let toolCalls = 0;
    const seenCalls = new Set<string>();
    const settle = async (isPending: () => boolean): Promise<string> => {
      let idleSince = Date.now();
      while (Date.now() < deadline) {
        engine.assertRunning();
        const { session, ui } = store.getState();
        const calls = session.history.flatMap(
          (item) => item.toolCallStates ?? [],
        );
        for (const call of calls) seenCalls.add(call.toolCallId);
        toolCalls = seenCalls.size;
        if (ui.showDialog) {
          const error = (ui.dialogMessage as any)?.props?.error;
          return `error: ${String(error?.message ?? error).split("\n")[0]}`;
        }
        if (session.inlineErrorMessage) {
          return `error: ${session.inlineErrorMessage}`;
        }
        const waiting = session.isStreaming
          ? undefined
          : calls.find((call) => call.status === "generated");
        if (waiting) {
          const { toolCallId } = waiting;
          const terminalCommand = getTerminalCommand(waiting);
          const allowed =
            terminalCommand !== undefined &&
            (allowedCommands.some((command) =>
              matchesArgPattern(command, terminalCommand),
            ) ||
              (astGrep && isAstGrepSearch(terminalCommand)));
          if (allowed) {
            void store.dispatch(callToolById({ toolCallId }));
          } else {
            deniedCalls++;
            await store.dispatch(cancelToolCallThunk({ toolCallId }));
          }
        }
        if (
          waiting ||
          isPending() ||
          session.isStreaming ||
          calls.some((call) => ["generating", "calling"].includes(call.status))
        ) {
          idleSince = Date.now();
        } else if (Date.now() - idleSince > 1000) {
          return "finished";
        }
        await sleep(50);
      }
      await store.dispatch(cancelStream());
      return "timeout";
    };

    let reply: string | undefined;
    let stop: string;
    if (mode === "raw") {
      const { title } = selectSelectedChatModel(store.getState())!;
      ({ reply, stop } = await askRaw(messenger, title, task));
      writeFiles(workspace, parseFileBlocks(reply));
    } else {
      let sending = true;
      void store
        .dispatch(
          streamResponseThunk({
            editorState: {
              type: "doc",
              content: [
                {
                  type: "paragraph",
                  content: [
                    {
                      type: "text",
                      text:
                        task.prompt +
                        (astGrep ? AST_GREP_HINT : "") +
                        CLAIM_REQUEST,
                    },
                  ],
                },
                ...(task.image
                  ? [{ type: "image", attrs: { src: task.image } }]
                  : []),
              ],
            },
            modifiers: { useCodebase: false, noContext: true },
          }),
        )
        .finally(() => (sending = false));
      stop = await settle(() => sending);
    }

    if (mode === "plan" && stop === "finished") {
      if (store.getState().session.plan) {
        fireEvent.click(await screen.findByTestId("start-plan-implementation"));
        stop = (await waitFor(
          () => store.getState().session.isStreaming,
          Math.min(deadline, Date.now() + 30_000),
        ))
          ? await settle(() => false)
          : "error: implementation did not start";
      } else {
        stop = "no plan";
      }
    }
    const seconds = (Date.now() - started) / 1000;

    const { history, plan } = store.getState().session;
    const last = history.findLast((item) => item.message.role === "assistant");
    const answer = (
      reply ?? (last ? renderChatMessage(last.message) : "")
    ).trim();
    const changedLines = countChangedLines(workspace);
    const claim = readClaim(answer);
    const { passed, reason } = gradeTask(task, workspace, answer);
    const result: RunResult = {
      task: task.id,
      mode,
      repeat,
      passed,
      reason,
      claim: claim === "none" && plan?.status === "completed" ? "done" : claim,
      stop,
      promptTokens: engine.usage.reduce((sum, u) => sum + u.promptTokens, 0),
      completionTokens: engine.usage.reduce(
        (sum, u) => sum + u.completionTokens,
        0,
      ),
      requests: engine.usage.length,
      toolCalls,
      deniedCalls,
      changedLines,
      seconds,
    };
    writeFileSync(
      join(outputDir, `${mode}-${task.id}-${repeat}.json`),
      JSON.stringify({ result, answer, plan, history }, null, 2),
    );
    return result;
  } finally {
    cleanup();
    await engine.close();
    rmSync(root, { recursive: true, force: true });
  }
}

async function describeModel(): Promise<Record<string, string>> {
  if (provider !== "ollama") return {};
  const base = "http://localhost:11434/api";
  const { models } = await (await fetch(`${base}/tags`)).json();
  const { version } = await (await fetch(`${base}/version`)).json();
  const installed = models.find((entry: any) => entry.name === model);
  if (!installed) throw new Error(`${model} is not installed in Ollama.`);
  return {
    digest: installed.digest.slice(0, 12),
    size: `${installed.details.parameter_size}, ${installed.details.quantization_level}`,
    ollama: version,
  };
}

function describeGpu(): string {
  try {
    return execFileSync(
      "nvidia-smi",
      ["--query-gpu=name,memory.total", "--format=csv,noheader"],
      { encoding: "utf8" },
    ).trim();
  } catch {
    return "none detected";
  }
}

function desktopVersion(): string {
  const path = resolve(import.meta.dirname, "../../../desktop/package.json");
  return JSON.parse(readFileSync(path, "utf8")).version;
}

function savedResults(root: string): SavedResults[] {
  return readdirSync(root)
    .sort()
    .map((run) => join(root, run, "results.json"))
    .filter((path) => existsSync(path))
    .map((path) => JSON.parse(readFileSync(path, "utf8")))
    .filter((saved) => saved.settings);
}

describe("agent baseline", () => {
  const results: RunResult[] = [];
  let modelDetails: Record<string, string>;

  beforeAll(async () => {
    mkdirSync(outputDir, { recursive: true });
    modelDetails = await describeModel();
  });

  afterAll(() => {
    if (!results.length) return;
    const settings = {
      model: `${provider}/${model}`,
      ...modelDetails,
      "context length": contextLength,
      "repeats per task": repeats,
      "timeout per run": `${timeoutSeconds} s`,
      "lean change rules": leanRules ? "default" : "off",
      "ast-grep": astGrep
        ? execFileSync("ast-grep", ["--version"], { encoding: "utf8" })
            .trim()
            .replace("ast-grep ", "")
        : "off",
      "allowed commands": allowedCommands.join(", "),
      release: desktopVersion(),
      commit: git(import.meta.dirname, "rev-parse", "HEAD").trim(),
      cpu: cpus()[0].model,
      gpu: describeGpu(),
    };
    const report = renderReport(settings, results);
    writeFileSync(
      join(outputDir, "results.json"),
      JSON.stringify({ settings, results }),
    );
    writeFileSync(join(outputDir, "report.md"), report);
    writeFileSync(
      join(outputDir, "..", "comparison.md"),
      renderComparison(savedResults(join(outputDir, ".."))),
    );
    process.stdout.write(`\n${report}\nSaved in ${outputDir}\n`);
  });

  for (const task of tasks) {
    if (selectedTasks && !selectedTasks.includes(task.id)) continue;
    for (const mode of modes) {
      for (let repeat = 1; repeat <= repeats; repeat++) {
        it(`${mode} ${task.id} ${repeat}`, async () => {
          const result = await runTask(task, mode, repeat);
          results.push(result);
          process.stdout.write(
            `${mode} ${task.id} ${repeat}: ${result.passed ? "passed" : `failed (${result.reason?.split("\n")[0]})`}, ${result.stop}, claim ${result.claim}, ${result.toolCalls} tool calls, ${result.seconds.toFixed(1)} s\n`,
          );
        });
      }
    }
  }
});
