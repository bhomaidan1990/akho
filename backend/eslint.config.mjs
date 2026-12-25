import tsParser from "@typescript-eslint/parser";
import tsPlugin from "@typescript-eslint/eslint-plugin";
import importPlugin from "eslint-plugin-import-x";

const sharedRules = {
  "no-negated-condition": "warn",
  "@typescript-eslint/naming-convention": "off",
  "@typescript-eslint/no-misused-promises": "error",
  "no-throw-literal": "warn",
  "import-x/order": "off",
};

export default [
  {
    ignores: ["out", "dist", "**/*.d.ts"],
  },
  {
    files: ["**/*.{ts,tsx}"],
    languageOptions: {
      parser: tsParser,
      parserOptions: {
        ecmaVersion: 6,
        sourceType: "module",
        project: "./tsconfig.json",
        tsconfigRootDir: import.meta.dirname,
      },
    },
    plugins: {
      "@typescript-eslint": tsPlugin,
      "import-x": importPlugin,
    },
    rules: {
      ...sharedRules,
      "@typescript-eslint/no-floating-promises": "error",
      "curly": "off",
      "eqeqeq": "error",
      "complexity": ["error", { "max": 36 }],
      "max-lines-per-function": ["error", { "max": 500 }],
      "max-statements": ["error", { "max": 108 }],
      "max-depth": ["error", { "max": 6 }],
      "max-nested-callbacks": ["error", { "max": 4 }],
      "max-params": ["error", { "max": 8 }],
    },
  },
  {
    files: [
      "**/*.test.ts",
      "**/*.test.tsx",
      "**/*.spec.ts",
      "**/*.spec.tsx",
      "**/*.vitest.ts",
    ],
    rules: {
      "max-lines-per-function": "off",
    },
  },
];
