export type PlanPreviewStatus =
  "pending" | "in_progress" | "completed" | "failed" | "blocked" | "skipped";

/** Status text shown at the right of each plain task row. No icons. */
export const PLAN_STATUS_LABELS: Record<PlanPreviewStatus, string> = {
  pending: "Pending",
  in_progress: "Running",
  completed: "Done",
  failed: "Failed",
  blocked: "Blocked",
  skipped: "Skipped",
};

export function isManagedPlanPath(path: string): boolean {
  return /(^|\/)\.continue\/plans\/[^/]+\/PLAN\.md$/.test(
    path.replaceAll("\\", "/"),
  );
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function inline(text: string): string {
  return escapeHtml(text)
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
}

function stripMetadata(line: string): string {
  return line.replace(/<!--[\s\S]*?-->/g, "").trimEnd();
}

interface PreviewTask {
  title: string;
  status: PlanPreviewStatus;
  details: string[];
}

function taskStatus(
  checked: boolean,
  suffix: string | undefined,
  metadata: string | undefined,
): PlanPreviewStatus {
  if (metadata) {
    try {
      const status = JSON.parse(metadata).status as string;
      if (status in PLAN_STATUS_LABELS) {
        return status as PlanPreviewStatus;
      }
    } catch {
      // Preview stays readable even if metadata is malformed.
    }
  }
  const normalized = suffix?.trim().replaceAll(" ", "_").toLowerCase();
  if (normalized && normalized in PLAN_STATUS_LABELS) {
    return normalized as PlanPreviewStatus;
  }
  return checked ? "completed" : "pending";
}

/**
 * Render a Continue-managed PLAN.md as the protected center preview:
 * minimal header with objective and thin progress bar, then tasks as a
 * plain list with a side line and small status circles. Metadata
 * comments are never shown. The result is read-only markup; editing
 * stays in the controlled plan flow, never in this preview.
 */
export function renderPlanPreview(markdown: string): string {
  const lines = markdown.split(/\r?\n/);
  let title = "PLAN.md";
  let planStatus = "draft";
  const sections = new Map<string, string[]>();
  const tasks: PreviewTask[] = [];
  let section = "";
  let currentTask: PreviewTask | undefined;

  for (const raw of lines) {
    const planMeta = raw.match(/<!--\s*continue-plan:\s*(\{.*\})\s*-->/);
    if (planMeta) {
      try {
        planStatus = JSON.parse(planMeta[1]).status ?? planStatus;
      } catch {
        // Keep the default label.
      }
      continue;
    }
    if (raw.startsWith("# ")) {
      title = stripMetadata(raw.slice(2)).trim() || title;
      continue;
    }
    if (raw.startsWith("## ")) {
      section = stripMetadata(raw.slice(3)).trim();
      currentTask = undefined;
      if (!sections.has(section)) sections.set(section, []);
      continue;
    }
    const taskMatch = raw.match(
      /^- \[( |x|X)\]\s+(.*?)(?:\s+\(([^)]+)\))?\s*(?:<!--\s*continue-task:\s*(\{.*\})\s*-->)?\s*$/,
    );
    if (section === "Tasks" && taskMatch) {
      currentTask = {
        title: stripMetadata(taskMatch[2]).trim(),
        status: taskStatus(
          taskMatch[1].toLowerCase() === "x",
          taskMatch[3],
          taskMatch[4],
        ),
        details: [],
      };
      tasks.push(currentTask);
      continue;
    }
    const clean = stripMetadata(raw);
    if (currentTask && /^\s{2,}\S/.test(raw)) {
      currentTask.details.push(clean.trim());
    } else if (section && clean.trim()) {
      sections.get(section)?.push(clean.replace(/^>\s?/, "").trim());
    }
  }

  const completed = tasks.filter((task) => task.status === "completed").length;
  const percent = tasks.length
    ? Math.round((100 * completed) / tasks.length)
    : 0;
  const objective = (sections.get("Objective") ?? []).filter(Boolean);
  const sectionHtml = (name: string) => {
    const body = sections.get(name)?.filter(Boolean) ?? [];
    if (!body.length) return "";
    const items = body
      .map((line) =>
        line.startsWith("- ")
          ? `<li>${inline(line.slice(2))}</li>`
          : `<p>${inline(line)}</p>`,
      )
      .join("");
    const wrapped =
      items.includes("<li>") && !items.includes("<p>")
        ? `<ul>${items}</ul>`
        : items;
    return `<section class="plan-section"><h2>${escapeHtml(name)}</h2>${wrapped}</section>`;
  };
  const rowHtml = (
    rowTitle: string,
    status: PlanPreviewStatus,
    detailsHtml: string,
    extraClass = "",
  ) =>
    `<li class="plan-task is-${status}${extraClass}" data-status="${status}"><span class="plan-rail" aria-hidden="true"><span class="plan-dot"></span></span><div class="plan-task-body"><p class="plan-task-title">${inline(rowTitle)}</p>${detailsHtml}</div><span class="plan-status-text">${PLAN_STATUS_LABELS[status]}</span></li>`;
  const tasksHtml = tasks
    .map((task) => {
      const details = task.details
        .filter((line) => !line.startsWith("Continue files:"))
        .map((line) => `<p class="plan-task-detail">${inline(line)}</p>`)
        .join("");
      const files = task.details
        .filter((line) => line.startsWith("Continue files:"))
        .map(
          (line) =>
            `<p class="plan-task-detail plan-files">${inline(line.replace("Continue files:", "Files:"))}</p>`,
        )
        .join("");
      return rowHtml(task.title, task.status, details + files);
    })
    .join("");
  // Validation is a final fresh session after the tasks. PLAN.md only
  // records it through the plan status, so it reads Done once the plan
  // completed and Pending in the same row language before that.
  const validationStatus: PlanPreviewStatus =
    planStatus === "completed" ? "completed" : "pending";
  const validationHtml = tasks.length
    ? rowHtml("Validation", validationStatus, "", " is-validation")
    : "";
  const objectiveHtml = objective.length
    ? `<p class="plan-objective">${objective.map(inline).join(" ")}</p>`
    : "";

  return `<article class="plan-preview" aria-label="Protected preview">
<header class="plan-header"><p class="plan-kicker">Protected preview</p><h1>${inline(title)}</h1>${objectiveHtml}
<div class="plan-progress-row"><div class="plan-progress-bar" role="progressbar" aria-label="Plan progress" aria-valuemin="0" aria-valuemax="${tasks.length}" aria-valuenow="${completed}"><span style="width:${percent}%"></span></div><span class="plan-count">${completed} / ${tasks.length} done</span></div></header>
<section class="plan-section"><h2>Tasks</h2><ul class="plan-tasks">${tasksHtml}${validationHtml}</ul></section>
${sectionHtml("Summary")}${sectionHtml("Original request")}${sectionHtml("Decisions")}${sectionHtml("Risks and constraints")}${sectionHtml("Testing and validation")}
</article>`;
}
