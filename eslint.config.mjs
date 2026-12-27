import nextCoreWebVitals from "eslint-config-next/core-web-vitals";
import nextTypescript from "eslint-config-next/typescript";

/**
 * AeroGuard lint policy — strict by design (v4.5):
 * every rule below is an ERROR; there are no warning-level rules, so CI can
 * enforce `--max-warnings 0` as a hard gate. The few intentionally-disabled
 * entries carry a written justification each.
 */
const eslintConfig = [
  ...nextCoreWebVitals,
  ...nextTypescript,
  {
    rules: {
      // ---- TypeScript correctness ------------------------------------
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
          ignoreRestSiblings: true,
        },
      ],
      "@typescript-eslint/no-non-null-assertion": "error",
      "@typescript-eslint/ban-ts-comment": ["error", { "ts-ignore": "allow-with-description" }],
      "@typescript-eslint/no-require-imports": "error",

      // ---- Core JS correctness ----------------------------------------
      "prefer-const": "error",
      "no-var": "error",
      "eqeqeq": ["error", "smart"],
      "no-debugger": "error",
      "no-empty": ["error", { allowEmptyCatch: true }],
      "no-irregular-whitespace": "error",
      "no-mixed-spaces-and-tabs": "error",
      "no-unreachable": "error",
      "no-useless-escape": "error",
      "no-fallthrough": "error",
      "no-case-declarations": "error",

      // ---- React correctness ------------------------------------------
      "react-hooks/exhaustive-deps": "error",
      "react-hooks/purity": "error",
      // async data-fetch effects legitimately call setState after await;
      // refactoring every fetch effect would add churn without safety gain
      "react-hooks/set-state-in-effect": "off",
      "react/no-unescaped-entities": "error",
      "react/display-name": "error",
      "react/prop-types": "off", // TypeScript's prop checking supersedes this

      // ---- Next.js -----------------------------------------------------
      // The app intentionally renders real <img> for screenshots/favicon-ish
      // spots where next/image adds no value (static, layout-critical media)
      "@next/next/no-img-element": "error",
      "@next/next/no-html-link-for-pages": "error",
    },
  },
  {
    // Production-code ceilings (the modularity contract, CI-enforced).
    // Oversized files and functions are exactly what static maintainability
    // reviews penalise — these keep the v4.8 decomposition from regressing.
    // Scoped to src/ on purpose: test suites and scripts legitimately run
    // longer. Next contract steps (roadmap, CONTRIBUTING.md): per-function
    // cyclomatic complexity (≤ 12) and nesting depth (≤ 4) — both currently
    // documented, not enforced, because the SSE frame parsers and the
    // dispatch-style route handlers need a deliberate flattening first.
    files: ["src/**/*.ts", "src/**/*.tsx"],
    rules: {
      "max-lines": ["error", { "max": 420, "skipBlankLines": true, "skipComments": true }],
      "max-lines-per-function": ["error", { "max": 320, "skipBlankLines": true, "skipComments": true }],
    },
  },
  {
    // Server-side files log lifecycle/diagnostic lines to serverless stdout —
    // that is their observability channel, so console.log is legitimate there.
    // NOTE: `files` arrays here are positive-only — mixing negated patterns
    // into `files` flips ESLint to "match all except" semantics.
    files: [
      "src/lib/**/*.ts",
      "src/app/api/**/*.ts",
      "scripts/**/*.mjs",
      "scripts/**/*.ts",
      "report/**/*.mjs",
    ],
    rules: {
      "no-console": "off",
    },
  },
  {
    // Client code ships to the browser: no stray logging, ever.
    files: ["src/components/**/*.{ts,tsx}", "src/app/**/*.{ts,tsx}"],
    rules: {
      "no-console": ["error", { allow: ["warn", "error"] }],
    },
  },
  {
    // API routes are server code (matches the client glob above only by
    // directory); this later block wins and restores server logging rights.
    files: ["src/app/api/**/*.ts"],
    rules: {
      "no-console": "off",
    },
  },
  {
    // Test fixtures legitimately assert known shapes; guarding every access
    // with runtime checks would bury the actual assertions under ceremony.
    files: ["tests/**/*.ts"],
    rules: {
      "@typescript-eslint/no-non-null-assertion": "off",
    },
  },
  {
    ignores: [
      "node_modules/**",
      ".next/**",
      "out/**",
      "build/**",
      "next-env.d.ts",
      "examples/**",
      "skills",
      // reference assets shipped as documentation (the page-redesigner skill
      // templates) — they are copied into projects, never bundled or linted here
      "docs/skills/**",
    ],
  },
];

export default eslintConfig;
