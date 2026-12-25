import { cn } from "../../util/cn";

type DashboardTone = "default" | "success" | "warning" | "danger";

interface DashboardMetricCardProps {
  title: string;
  value: string | number;
  detail: React.ReactNode;
  icon: React.ReactNode;
  tone?: DashboardTone;
  onClick?: () => void;
}

const metricToneClasses: Record<DashboardTone, string> = {
  default: "text-foreground",
  success: "text-success",
  warning: "text-warning",
  danger: "text-error",
};

export function DashboardMetricCard({
  title,
  value,
  detail,
  icon,
  tone = "default",
  onClick,
}: DashboardMetricCardProps) {
  const className = cn(
    "min-w-0 rounded-default border border-solid border-vsc-input-border bg-editor px-4 py-3 text-left",
    onClick &&
      "cursor-pointer transition-colors hover:border-border-focus hover:bg-background focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-border-focus",
  );

  const content = (
    <>
      <div className="flex items-center justify-between gap-3">
        <p className="m-0 truncate text-xs font-medium uppercase tracking-wide text-description">
          {title}
        </p>
        <span className="shrink-0 text-description" aria-hidden="true">
          {icon}
        </span>
      </div>
      <p
        className={cn(
          "mb-1 mt-3 text-3xl font-semibold tabular-nums",
          metricToneClasses[tone],
        )}
      >
        {value}
      </p>
      <div className="text-xs leading-relaxed text-description-muted">
        {detail}
      </div>
    </>
  );

  if (onClick) {
    return (
      <button
        type="button"
        className={cn("w-full", className)}
        onClick={onClick}
      >
        {content}
      </button>
    );
  }

  return <article className={className}>{content}</article>;
}

interface DashboardPanelProps {
  title: string;
  description?: string;
  actions?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}

export function DashboardPanel({
  title,
  description,
  actions,
  children,
  className,
}: DashboardPanelProps) {
  return (
    <section
      className={cn(
        "min-w-0 rounded-default border border-solid border-vsc-input-border bg-editor p-4",
        className,
      )}
    >
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="m-0 text-sm font-semibold text-foreground">{title}</h2>
          {description && (
            <p className="mb-0 mt-1 text-xs leading-relaxed text-description-muted">
              {description}
            </p>
          )}
        </div>
        {actions}
      </div>
      {children}
    </section>
  );
}

interface DashboardStatusBadgeProps {
  status: string;
}

function statusTone(status: string): DashboardTone {
  switch (status.toLowerCase()) {
    case "connected":
    case "complete":
    case "completed":
      return "success";
    case "indexing":
    case "connecting":
    case "authenticating":
    case "pending":
    case "generating":
    case "running":
    case "blocked":
      return "warning";
    case "error":
    case "failed":
      return "danger";
    default:
      return "default";
  }
}

const statusToneClasses: Record<DashboardTone, string> = {
  default: "border-input-border bg-input text-description",
  success: "border-success/40 bg-success/10 text-success",
  warning: "border-warning/40 bg-warning/10 text-warning",
  danger: "border-error/40 bg-error/10 text-error",
};

export function DashboardStatusBadge({ status }: DashboardStatusBadgeProps) {
  const tone = statusTone(status);

  return (
    <span
      aria-label={`Status: ${status}`}
      className={cn(
        "inline-flex shrink-0 items-center rounded-full border border-solid px-2 py-0.5 text-[11px] font-medium capitalize",
        statusToneClasses[tone],
      )}
    >
      {status.replaceAll("-", " ")}
    </span>
  );
}
