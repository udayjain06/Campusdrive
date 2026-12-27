import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

export default [
  { ignores: ["node_modules/**", "dist/**", "coverage/**"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  { files: ["**/*.ts"], rules: { "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_" }] } },
  { files: ["frontend/**/*.js"], languageOptions: { globals: globals.browser } },
  { files: ["api/**/*.js", "**/*.mjs"], languageOptions: { globals: globals.node } },
  { rules: { "no-control-regex": "off" } },
];
