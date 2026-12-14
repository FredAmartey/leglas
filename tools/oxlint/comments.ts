import { definePlugin, defineRule, type Comment } from "@oxlint/plugins";

const directive = [
  /^@(?:vitest-environment|ts-expect-error|ts-check|effect-diagnostics|jsx|jsxImportSource|jsxRuntime)\b/u,
  /^(?:eslint|oxlint)-(?:disable-next-line|disable-line|enable)\b/u,
  /^(?:prettier-ignore\b|\/\s*<reference\b|[#@]__PURE__|(?:v8|istanbul|c8) ignore\b)/u,
];

function typeOnly(text: string) {
  const tags = text.split("\n").map((line) => line.replace(/^\s*\*?\s*/u, "").trim());

  return tags.every(
    (tag) =>
      !tag ||
      /^@(?:(?:type|returns?|satisfies|this|extends|implements)\s+\{.+\}|(?:typedef|param)\s+\{.+\}\s+[\w$.[\]]+)$/u.test(
        tag,
      ),
  );
}

function required(comment: Comment, file: string) {
  const text = comment.value.trim();

  if (comment.type === "Shebang" || !text || directive.some((pattern) => pattern.test(text)))
    return true;

  if (/^SAFETY:\s*\S/u.test(text)) return true;

  if (/^External:\s*\S/i.test(text) && /https?:\/\/\S+/u.test(text)) return true;

  if (/^(?:[!*]\s*)?(?:SPDX-License-Identifier:|Copyright\b|@license\b|@preserve\b)/iu.test(text))
    return true;

  if (comment.type !== "Block" || !text.startsWith("*")) return false;

  return /(?:^|\s)@public\b/u.test(text) || (/\.[cm]?jsx?$/u.test(file) && typeOnly(text));
}

const noProse = defineRule({
  meta: { type: "problem", schema: [] },
  create(context) {
    return {
      Program(program) {
        const publicTypes: Array<readonly [number, number]> = [];

        for (const item of program.body) {
          if (item.type !== "ExportNamedDeclaration") continue;

          const declaration = item.declaration;

          if (
            declaration?.type === "TSTypeAliasDeclaration" ||
            declaration?.type === "TSInterfaceDeclaration"
          ) {
            publicTypes.push(declaration.range);
          } else if (declaration?.type === "FunctionDeclaration") {
            for (const param of declaration.params) {
              if (param.type === "Identifier" && param.typeAnnotation)
                publicTypes.push(param.typeAnnotation.range);
            }
          }
        }

        for (const comment of context.sourceCode.getAllComments()) {
          if (required(comment, context.filename)) continue;

          if (
            comment.type === "Block" &&
            comment.value.startsWith("*") &&
            publicTypes.some(([start, end]) => start <= comment.range[0] && end >= comment.range[1])
          )
            continue;

          context.report({
            node: comment,
            message:
              "Move prose into names, types or tests. For an external constraint use External: with a source URL.",
          });
        }
      },
    };
  },
});

export default definePlugin({ meta: { name: "project" }, rules: { "no-prose-comments": noProse } });
