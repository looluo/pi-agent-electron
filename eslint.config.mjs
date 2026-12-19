import tseslint from "typescript-eslint";

// TypeScript the fork owns: the main process, the preload bridge, the E2E specs and the root configs.
const FORK_TS_FILES = ["electron/**/*.ts", "tests/e2e/**/*.ts", "*.config.ts"];

// The bug-catching rules, for every linted file.
const CORE_RULES = {
  "no-debugger": "error",
  "no-dupe-keys": "error",
  "no-duplicate-case": "error",
  "no-unreachable": "error",
  "use-isnan": "error",
  "valid-typeof": "error",
};

export default [
  {
    ignores: [
      "node_modules/**",
      "out/**",
      "release/**",
      "dist/**",
      ".next/**",
      "pi-web/src/public/**",
      "tests/.artifacts/**",
      // The Claude desktop app keeps this repo's git worktrees in here.
      ".claude/worktrees/**",
    ],
  },
  {
    files: ["**/*.mjs", "**/*.js"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
    },
    rules: { ...CORE_RULES },
  },
  {
    files: ["pi-web/src/**/*.test.mjs"],
    rules: {
      // Upstream-synced test fixtures occasionally duplicate stub keys or keep unreachable assertions.
      "no-dupe-keys": "off",
      "no-unreachable": "off",
    },
  },
  // The recommended set needs no type information, so lint stays fast and independent of
  // the tsconfigs. `base` sets the parser and has no `files` of its own, so every element
  // is scoped here.
  ...tseslint.configs.recommended.map(({ files, ...config }) => ({ ...config, files: FORK_TS_FILES })),
  {
    files: FORK_TS_FILES,
    rules: {
      // After the preset, so the two rules it switches off for TypeScript stay on.
      ...CORE_RULES,
      "@typescript-eslint/no-unused-vars": "error",
    },
  },
];
