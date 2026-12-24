import js from "@eslint/js";
import next from "@next/eslint-plugin-next";
import reactHooks from "eslint-plugin-react-hooks";
import globals from "globals";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["**/node_modules/", "**/dist/", "**/.next/", "**/.turbo/", "out/", "storage/", "docs/", ".github/", "**/next-env.d.ts"] },
  js.configs.recommended,
  tseslint.configs.recommended,
  {
    languageOptions: { globals: globals.node },
    rules: {
      // `catch {}` is how this code says "ignore the failure and use the fallback below".
      "no-empty": ["error", { allowEmptyCatch: true }],
      // Entry points declare `let app` so an earlier callback can safely read `app?.log`.
      "prefer-const": ["error", { ignoreReadBeforeAssign: true }],
      // A leading underscore marks a value that is unused on purpose.
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_", ignoreRestSiblings: true },
      ],
    },
  },
  {
    files: ["apps/web/**/*.{ts,tsx}"],
    languageOptions: { globals: { ...globals.browser, ...globals.node } },
    settings: { next: { rootDir: "apps/web" } },
    plugins: { "react-hooks": reactHooks, "@next/next": next },
    rules: {
      "react-hooks/rules-of-hooks": "error",
      "react-hooks/exhaustive-deps": "warn",
      ...next.configs.recommended.rules,
      ...next.configs["core-web-vitals"].rules,
      // Full page loads here are deliberate: they drop client state after a login or workspace change.
      "@next/next/no-location-assign-relative-destination": "off",
    },
  },
  {
    // Test fakes and response bodies don't need full types.
    files: ["**/test/**"],
    rules: { "@typescript-eslint/no-explicit-any": "off" },
  },
);
