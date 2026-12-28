import winston from "winston";
import { colorsEnabled } from "@continuedev/shared/util/colorEnv";

function stderrColorsEnabled(): boolean {
  return colorsEnabled(process.env, Boolean(process.stderr?.isTTY));
}

function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;]*m/g, "");
}

function formatLogLine(
  level: string,
  message: string,
  meta: Record<string, unknown>,
): string {
  const key = stripAnsi(level).toLowerCase();
  const labels: Record<string, string> = {
    error: "ERROR",
    warn: "WARN",
    info: "INFO",
  };
  const label = labels[key] ?? key.toUpperCase();
  const metaStr = Object.keys(meta).length ? ` ${JSON.stringify(meta)}` : "";
  const prefix = "[@continuedev]";
  if (!stderrColorsEnabled()) {
    return `${prefix} ${label}: ${message}${metaStr}`;
  }
  const colors: Record<string, string> = {
    error: "\x1b[31m\x1b[1m",
    warn: "\x1b[33m",
    info: "\x1b[36m",
  };
  const reset = "\x1b[0m";
  const open = colors[key] ?? "";
  return `${open}${prefix} ${label}${reset}: ${message}${metaStr}`;
}

class LoggerClass {
  private static instance: LoggerClass;
  private winston: winston.Logger;

  private constructor() {
    this.winston = winston.createLogger({
      level: "info",
      format: winston.format.combine(
        winston.format.printf(({ level, message, ...meta }) =>
          formatLogLine(
            String(level),
            String(message),
            meta as Record<string, unknown>,
          ),
        ),
      ),
      transports: [
        ...(process.env.NODE_ENV === "test"
          ? [
              new winston.transports.File({
                filename: "e2e.log",
                level: "info",
              }),
            ]
          : []),
        new winston.transports.Console({
          stderrLevels: ["error", "warn", "info", "debug"],
        }),
      ],
    });
  }

  public static getInstance(): LoggerClass {
    if (!LoggerClass.instance) {
      LoggerClass.instance = new LoggerClass();
    }
    return LoggerClass.instance;
  }

  public log(message: string, meta?: any): void {
    this.winston.info(message, meta);
  }

  public debug(message: string, meta?: any): void {
    this.winston.debug(message, meta);
  }

  public info(message: string, meta?: any): void {
    this.winston.info(message, meta);
  }

  public warn(message: string, meta?: any): void {
    this.winston.warn(message, meta);
  }

  public error(
    error: Error | string | unknown,
    context?: Record<string, any>,
  ): void {
    let errorMessage: string;

    if (error instanceof Error) {
      errorMessage = error.message;
    } else if (typeof error === "string") {
      errorMessage = error;
    } else {
      errorMessage = "An unknown error occurred";
    }

    this.winston.error(errorMessage, context);
  }
}

export const Logger = LoggerClass.getInstance();
