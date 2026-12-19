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
    rules: {
      "no-debugger": "error",
      "no-dupe-keys": "error",
      "no-duplicate-case": "error",
      "no-unreachable": "error",
      "use-isnan": "error",
      "valid-typeof": "error",
    },
  },
  {
    files: ["pi-web/src/**/*.test.mjs"],
    rules: {
      // Upstream-synced test fixtures occasionally duplicate stub keys or keep unreachable assertions.
      "no-dupe-keys": "off",
      "no-unreachable": "off",
    },
  },
];
