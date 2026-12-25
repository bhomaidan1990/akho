import { FQSN, PlatformClient, SecretResult, SecretType } from "../yaml-schema";
import { IDE } from "../..";
import { getContinueDotEnv } from "../../util/paths";

export class LocalPlatformClient implements PlatformClient {
  // The IDE is kept for constructor compatibility with existing callers.
  // Secret resolution no longer reads through it: workspace .env files
  // are hard-denied by the workspace FS policy (sensitive file), so
  // probing them through ide.fileExists/readFile could never succeed
  // and only produced policy denial log lines on every config load
  // once ~/.continue/.env stopped containing the secret (for example
  // after migration into the system keychain). This matches the MCP
  // secret resolver, which also refuses workspace .env files so a
  // workspace definition cannot pull values out of them.
  constructor(private readonly ide: IDE) {
    void this.ide;
  }

  /**
   * Searches for a secret in ~/.continue/.env only. Keychain-stored
   * secrets reach the engine through the process environment (see
   * resolveFQSNs), and workspace .env files are never read.
   */
  private findSecretInEnvFiles(fqsn: FQSN): SecretResult | undefined {
    const secretValue = this.findSecretInLocalEnvFile(fqsn);

    if (secretValue) {
      return {
        found: true,
        fqsn,
        value: secretValue,
        secretLocation: {
          secretName: fqsn.secretName,
          secretType: SecretType.LocalEnv,
        },
      };
    }
    return undefined;
  }

  private findSecretInLocalEnvFile(fqsn: FQSN): string | undefined {
    try {
      const dotEnv = getContinueDotEnv();
      return dotEnv[fqsn.secretName];
    } catch (error) {
      console.warn(
        `Error reading ~/.continue/.env file: ${error instanceof Error ? error.message : String(error)}`,
      );
      return undefined;
    }
  }

  async resolveFQSNs(fqsns: FQSN[]): Promise<(SecretResult | undefined)[]> {
    if (fqsns.length === 0) {
      return [];
    }

    const results: (SecretResult | undefined)[] = [];

    for (let i = 0; i < fqsns.length; i++) {
      let secretResult = this.findSecretInEnvFiles(fqsns[i]);

      // If not found in ~/.continue/.env, try process.env. This is
      // where keychain-stored secrets are injected by the desktop app.
      if (!secretResult?.found) {
        const secretValueFromProcessEnv = process.env[fqsns[i].secretName];
        if (secretValueFromProcessEnv !== undefined) {
          secretResult = {
            found: true,
            fqsn: fqsns[i],
            value: secretValueFromProcessEnv,
            secretLocation: {
              secretName: fqsns[i].secretName,
              secretType: SecretType.ProcessEnv as SecretType.ProcessEnv,
            },
          };
        }
      }

      results[i] = secretResult;
    }

    return results;
  }
}
