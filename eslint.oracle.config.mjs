import oracles from "@tanstack/eslint-plugin-oracles";
import tsParser from "@typescript-eslint/parser";

export default [
  {
    files: ["tests/**/*.oracle.ts", "src/**/*.ts"],
    languageOptions: { parser: tsParser },
  },
  oracles.configs.recommended,
  oracles.configs.production,
];
