import { FQSN, SecretResult, SecretType } from "../yaml-schema";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  Mock,
  test,
  vi,
} from "vitest";
import { IDE } from "../..";
import { getContinueDotEnv } from "../../util/paths";
import { LocalPlatformClient } from "./LocalPlatformClient";

vi.mock("../../util/paths", { spy: true });

describe("LocalPlatformClient", () => {
  const testFQSN: FQSN = {
    packageSlugs: [
      {
        ownerSlug: "test-owner-slug",
        packageSlug: "test-package-slug",
      },
    ],
    secretName: "TEST_CONTINUE_SECRET_KEY",
  };
  const testFQSN2: FQSN = {
    packageSlugs: [
      {
        ownerSlug: "test-owner-slug-2",
        packageSlug: "test-package-slug-2",
      },
    ],
    secretName: "TEST_WORKSPACE_SECRET_KEY",
  };

  let testIde: IDE;
  beforeEach(
    /**dynamic import before each test for test isolation */
    async () => {
      const testFixtures = await import("../../test/fixtures");
      testIde = testFixtures.testIde;
    },
  );

  let secretValue: string;
  let envKeyValues: Record<string, unknown>;
  let envKeyValuesString: string;
  beforeEach(
    /**generate unique env key value pairs for each test */
    () => {
      secretValue = Math.floor(Math.random() * 100) + "";
      envKeyValues = {
        TEST_CONTINUE_SECRET_KEY: secretValue,
        TEST_WORKSPACE_SECRET_KEY: secretValue + "-workspace",
      };
      envKeyValuesString = Object.entries(envKeyValues)
        .map(([key, value]) => `${key}=${value}`)
        .join("\n");
    },
  );

  afterEach(() => {
    vi.resetAllMocks();
    vi.restoreAllMocks();
    vi.resetModules(); // clear dynamic imported module cache
  });

  test("should not be able to resolve FQSNs if they do not exist", async () => {
    const localPlatformClient = new LocalPlatformClient(testIde);
    const resolvedFQSNs = await localPlatformClient.resolveFQSNs([testFQSN]);

    expect(resolvedFQSNs.length).toBeGreaterThan(0);
    expect(resolvedFQSNs[0]?.found).toBeUndefined();
  });

  describe("searches for secrets in local .env files", () => {
    let getContinueDotEnv: Mock;
    beforeEach(async () => {
      const utilPaths = await import("../../util/paths");
      getContinueDotEnv = vi.fn(() => envKeyValues);
      utilPaths.getContinueDotEnv = getContinueDotEnv;
    });

    test("should be able to get secrets from ~/.continue/.env files", async () => {
      const localPlatformClient = new LocalPlatformClient(testIde);
      const resolvedFQSNs = await localPlatformClient.resolveFQSNs([testFQSN]);
      expect(getContinueDotEnv).toHaveBeenCalled();
      expect(resolvedFQSNs.length).toBe(1);
      expect(
        (resolvedFQSNs[0] as SecretResult & { value: unknown })?.value,
      ).toBe(secretValue);
    });
  });

  describe("does not read workspace .env files", () => {
    beforeEach(() => {
      vi.mocked(getContinueDotEnv).mockReturnValue({});
      delete process.env[testFQSN.secretName];
      delete process.env[testFQSN2.secretName];
    });

    // Workspace .env files are hard-denied by the workspace FS policy,
    // so probing them through the IDE could never succeed and only
    // logged policy denials on every config load. Secret resolution
    // must not touch them at all, matching the MCP secret resolver.
    test("never probes <workspace>/.continue/.env or <workspace>/.env", async () => {
      const fileExists = vi.fn(async () => true);
      const readFile = vi.fn(
        async () => `${testFQSN.secretName}=workspace-value`,
      );
      testIde.fileExists = fileExists;
      testIde.readFile = readFile;

      const localPlatformClient = new LocalPlatformClient(testIde);
      const resolvedFQSNs = await localPlatformClient.resolveFQSNs([
        testFQSN,
        testFQSN2,
      ]);

      const probedEnv = (mock: Mock) =>
        mock.mock.calls.filter(([uri]) => String(uri).includes(".env"));
      expect(probedEnv(fileExists)).toEqual([]);
      expect(probedEnv(readFile)).toEqual([]);
      expect(resolvedFQSNs).toEqual([undefined, undefined]);
    });
  });

  describe("should be able to get secrets from process.env", () => {
    const ogProcessEnv = { ...process.env };

    beforeEach(async () => {
      // Ensure secrets are not found in local .env files
      const utilPaths = await import("../../util/paths");
      utilPaths.getContinueDotEnv = vi.fn(() => ({}));

      // Ensure secrets are not found in workspace .env files
      testIde.fileExists = vi.fn(async () => false);
      testIde.readFile = vi.fn(async () => "");

      // Clear any potentially set process.env variables from previous tests in this block
      delete process.env[testFQSN.secretName];
      delete process.env[testFQSN2.secretName];
    });

    afterEach(() => {
      // Restore original process.env
      process.env = { ...ogProcessEnv };
    });

    test("should resolve secret from process.env if not found elsewhere", async () => {
      const processEnvSecretValue = "secret-from-process-env";
      process.env[testFQSN.secretName] = processEnvSecretValue;

      const localPlatformClient = new LocalPlatformClient(testIde);
      const resolvedFQSNs = await localPlatformClient.resolveFQSNs([testFQSN]);

      expect(resolvedFQSNs.length).toBe(1);
      const result = resolvedFQSNs[0];
      expect(result?.found).toBe(true);
      expect((result as SecretResult & { value: unknown })?.value).toBe(
        processEnvSecretValue,
      );
      expect(result?.secretLocation?.secretType).toBe(SecretType.ProcessEnv);
      // Check if the specific ProcessEnvSecretLocation is correctly formed
      expect(result?.secretLocation).toEqual(
        expect.objectContaining({
          secretName: testFQSN.secretName,
          secretType: SecretType.ProcessEnv,
        }),
      );
    });

    test("should return not found if secret is not in process.env or other locations", async () => {
      // Ensure it's not in process.env
      expect(process.env[testFQSN.secretName]).toBeUndefined();

      const localPlatformClient = new LocalPlatformClient(testIde);
      const resolvedFQSNs = await localPlatformClient.resolveFQSNs([testFQSN]);

      expect(resolvedFQSNs.length).toBe(1);
      expect(resolvedFQSNs[0]).toBeUndefined();
    });

    test("should prioritize local ~/.continue/.env file over process.env", async () => {
      const localEnvFileValue = "secret-from-local-dot-continue-env";
      const utilPaths = await import("../../util/paths");
      utilPaths.getContinueDotEnv = vi.fn(() => ({
        [testFQSN.secretName]: localEnvFileValue,
      }));

      process.env[testFQSN.secretName] =
        "secret-from-process-env-should-be-ignored";

      const localPlatformClient = new LocalPlatformClient(testIde);
      const resolvedFQSNs = await localPlatformClient.resolveFQSNs([testFQSN]);

      expect(resolvedFQSNs.length).toBe(1);
      const result = resolvedFQSNs[0];
      expect(result?.found).toBe(true);
      expect((result as SecretResult & { value: unknown })?.value).toBe(
        localEnvFileValue,
      );
      expect(result?.secretLocation?.secretType).toBe(SecretType.LocalEnv);
    });

    test("process.env wins without probing workspace .env files", async () => {
      const fileExists = vi.fn(async () => true);
      const readFile = vi.fn(
        async () => `${testFQSN.secretName}=workspace-value`,
      );
      testIde.fileExists = fileExists;
      testIde.readFile = readFile;

      process.env[testFQSN.secretName] = "secret-from-process-env";

      const localPlatformClient = new LocalPlatformClient(testIde);
      const resolvedFQSNs = await localPlatformClient.resolveFQSNs([testFQSN]);

      const probedEnv = (mock: Mock) =>
        mock.mock.calls.filter(([uri]) => String(uri).includes(".env"));
      expect(probedEnv(fileExists)).toEqual([]);
      expect(probedEnv(readFile)).toEqual([]);
      expect(resolvedFQSNs.length).toBe(1);
      const result = resolvedFQSNs[0];
      expect(result?.found).toBe(true);
      expect((result as SecretResult & { value: unknown })?.value).toBe(
        "secret-from-process-env",
      );
      expect(result?.secretLocation?.secretType).toBe(SecretType.ProcessEnv);
    });
  });
});
