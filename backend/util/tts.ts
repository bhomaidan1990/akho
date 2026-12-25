import { ChildProcess, spawn } from "child_process";
import os from "node:os";
import path from "node:path";

import { removeCodeBlocksAndTrim } from "@continuedev/shared/util";

import { readPreferredSpeechBackend } from "./speechBackend";
import type { IMessenger } from "../protocol/messenger";
import type { FromCoreProtocol, ToCoreProtocol } from "../protocol";

// The amount of time before a process is declared
// a zombie after executing .kill()
const ttsKillTimeout: number = 5000;

/**
 * Cleans a message text to safely be used in 'exec' context on host.
 *
 * Return modified message text.
 */
export function sanitizeMessageForTTS(message: string): string {
  message = removeCodeBlocksAndTrim(message);

  // Remove or replace problematic characters
  message = message
    .replace(/"/g, "")
    .replace(/`/g, "")
    .replace(/\$/g, "")
    .replace(/\\/g, "")
    .replace(/[&|;()<>]/g, "");

  message = message.trim().replace(/\s+/g, " ");

  return message;
}

type SpeechCommand = { command: string; args: string[] };

function speak(
  candidates: SpeechCommand[],
  input: string,
  onDone: () => void,
): void {
  const attempt = (index: number) => {
    const { command, args } = candidates[index];
    const child = spawn(command, args, {
      stdio: ["pipe", "ignore", "ignore"],
    });
    TTS.handle = child;
    let spawnFailed = false;
    child.on("error", (e: NodeJS.ErrnoException) => {
      spawnFailed = true;
      if (e.code === "ENOENT" && index + 1 < candidates.length) {
        attempt(index + 1);
        return;
      }
      if (e.code === "ENOENT") {
        // Warn once and stop retrying every agent turn: with no speech
        // program installed, each stream completion would otherwise
        // respawn all candidates and repeat this warning.
        if (!TTS.unavailable) {
          TTS.unavailable = true;
          const message =
            candidates.length > 1
              ? "Text-to-speech is unavailable. Install espeak-ng, then restart Continue, or turn off text-to-speech in settings."
              : `Text-to-speech is unavailable: ${command} was not found. Turn off text-to-speech in settings.`;
          console.warn(message);
          void TTS.messenger?.request("ttsUnavailable", { message });
        }
      } else {
        console.warn(`Text-to-speech failed: ${e.message}`);
      }
      onDone();
    });
    child.once("close", () => {
      if (TTS.handle === child) {
        TTS.handle = undefined;
      }
      if (!spawnFailed) {
        onDone();
      }
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(input);
  };
  attempt(0);
}

export class TTS {
  static os: string | undefined = undefined;
  static handle: ChildProcess | undefined = undefined;
  static unavailable = false;
  static messenger: IMessenger<ToCoreProtocol, FromCoreProtocol>;

  static async read(message: string) {
    if (TTS.unavailable) {
      return;
    }
    message = sanitizeMessageForTTS(message);
    if (!message) {
      return;
    }

    try {
      // Kill any active TTS processes
      await TTS.kill();
    } catch (e) {
      console.warn("Error killing TTS process: ", e);
      return;
    }

    let candidates: SpeechCommand[];
    let input = message;
    switch (TTS.os) {
      case "darwin":
        candidates = [{ command: "say", args: ["-f", "-"] }];
        break;
      case "win32":
        candidates = [
          {
            command: "powershell",
            args: [
              "-NoProfile",
              "-Command",
              "Add-Type -AssemblyName System.Speech; (New-Object System.Speech.Synthesis.SpeechSynthesizer).Speak([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd())))",
            ],
          },
        ];
        input = Buffer.from(message, "utf8").toString("base64");
        break;
      case "linux": {
        candidates = [
          { command: "espeak", args: ["--stdin"] },
          { command: "espeak-ng", args: ["--stdin"] },
          { command: "spd-say", args: ["-e"] },
          // User-local install (no sudo) when the desktop PATH does
          // not include ~/.local/bin.
          {
            command: path.join(os.homedir(), ".local", "bin", "espeak-ng"),
            args: ["--stdin"],
          },
        ];
        // Preferred backend from the speech-backend-select repair
        // (#396) goes first; the rest stay as fallbacks.
        const preferred = readPreferredSpeechBackend();
        if (preferred) {
          candidates.sort((a, b) =>
            a.command === preferred ? -1 : b.command === preferred ? 1 : 0,
          );
        }
        break;
      }
      default:
        console.log(
          "Text-to-speech is not supported on this operating system.",
        );
        return;
    }

    void TTS.messenger.request("setTTSActive", true);
    speak(candidates, input, () => {
      void TTS.messenger.request("setTTSActive", false);
    });
  }

  static async kill(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      // Only kill a TTS process if it's still running
      if (TTS.handle && TTS.handle.exitCode === null) {
        // Use a timeout in case of zombie processes
        let killTimeout: NodeJS.Timeout = setTimeout(() => {
          reject(`Unable to kill TTS process: ${TTS.handle?.pid}`);
        }, ttsKillTimeout);

        // Resolve once exited; a failed spawn emits close without exit.
        const done = () => {
          clearTimeout(killTimeout);
          TTS.handle = undefined;
          resolve();
        };
        TTS.handle.once("exit", done);
        TTS.handle.once("close", done);

        TTS.handle.kill();
      } else {
        resolve();
      }
    });
  }

  static async setup() {
    TTS.os = os.platform();
  }
}
