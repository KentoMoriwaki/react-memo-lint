import type { Plugin } from "@oxlint/plugins";
import hooks from "eslint-plugin-react-hooks";
import { compilerRules } from "./compiler-rules.js";
import { memoRules } from "./memo-lint/rules.js";
import { rules } from "./rules.js";

const plugin: Plugin = {
  meta: { name: "react-memo" },
  rules: { ...compilerRules(hooks), ...memoRules, ...rules },
};

export default plugin;
