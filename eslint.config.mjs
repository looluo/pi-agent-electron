import tseslint from "typescript-eslint";

const TS_FILES = ["**/*.ts", "**/*.tsx"];
const RENDERER_FILES = ["pi-web/src/**/*.ts", "pi-web/src/**/*.tsx"];

// The bug-catching rules, for every linted file.
const CORE_RULES = {
  "no-debugger": "error",
  "no-dupe-keys": "error",
  "no-duplicate-case": "error",
  "no-unreachable": "error",
  "use-isnan": "error",
  "valid-typeof": "error",
};

// A rule that reports nothing. It only gives a name to a disable comment: ESLint fails a
// file whose `eslint-disable` names a rule that nobody defined.
const reportsNothing = { meta: { schema: [] }, create: () => ({}) };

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
  // TypeScript: the fork's own code (electron/, tests/e2e/, the root configs) and the
  // upstream-synced renderer (pi-web/src/). The recommended set needs no type information,
  // so lint stays fast and independent of the tsconfigs. `base` sets the parser and has no
  // `files` of its own, so every element is scoped here.
  ...tseslint.configs.recommended.map(({ files, ...config }) => ({ ...config, files: TS_FILES })),
  {
    files: TS_FILES,
    rules: {
      // After the preset, so the two rules it switches off for TypeScript stay on.
      ...CORE_RULES,
      // A parameter that a stub keeps only for its upstream signature is named with a leading `_`.
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_" }],
    },
  },
  {
    files: RENDERER_FILES,
    plugins: {
      // Upstream pi-web lints with eslint-config-next, and its files carry `eslint-disable`
      // comments for rules of that setup: @next/next/no-img-element and
      // react-hooks/exhaustive-deps. Each is defined here as a rule that reports nothing.
      // When a sync brings a comment for another one, add it here rather than edit the
      // synced file: an edit turns its next sync from a wholesale copy into a three-way merge.
      "@next/next": { rules: { "no-img-element": reportsNothing } },
      "react-hooks": { rules: { "exhaustive-deps": reportsNothing } },
    },
    // For the same reason: a disable comment for a rule this fork does not run is not "unused".
    linterOptions: { reportUnusedDisableDirectives: "off" },
  },
];
