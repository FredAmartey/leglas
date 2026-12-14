import { realpathSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { Node, StringLiteral } from "@babel/types";
import type { KeepPlan } from "./keep.js";

const extensions = [".tsx", ".ts", ".jsx", ".js", ".mjs", ".cjs", ".mts", ".cts", ".json"];

function localFile(path: string): string | undefined {
  const candidates = [path];

  if (/\.[cm]?jsx?$/.test(path)) candidates.push(path.replace(/j(sx?)$/, "t$1"));

  if (path.endsWith(".js")) candidates.push(path.slice(0, -3) + ".tsx");

  for (const ext of extensions) candidates.push(path + ext);

  for (const ext of extensions) candidates.push(join(path, "index" + ext));

  return candidates.find((file) => statSync(file, { throwIfNoEntry: false })?.isFile());
}

function dependency(node: Node) {
  switch (node.type) {
    case "ImportDeclaration":
    case "ExportAllDeclaration":
    case "ExportNamedDeclaration":
      return node.source;
    case "TSImportType":
      return node.argument;
    case "TSExternalModuleReference":
      return node.expression;
    case "ImportExpression":
      return node.source;
    case "NewExpression": {
      const base = node.arguments[1];

      if (
        node.callee.type === "Identifier" &&
        node.callee.name === "URL" &&
        base?.type === "MemberExpression" &&
        base.object.type === "MetaProperty" &&
        base.property.type === "Identifier" &&
        base.property.name === "url"
      )
        return node.arguments[0];
      break;
    }

    case "CallExpression":
      if (node.callee.type === "Identifier" && node.callee.name === "require") {
        return node.arguments[0];
      }
  }

  return null;
}

// Edit only literal module references. Preserve directives, comments, JSX text
// and local bindings (including recursive calls to the old component name).
export async function relocate(cwd: string, plan: Extract<KeepPlan, { ok: true }>, source: string) {
  const [{ parse }, { traverseFast }] = await Promise.all([
    import("@babel/parser"),
    import("@babel/types"),
  ]);

  const { from, to } = plan.move;

  const ast = parse(source, {
    sourceType: "module",
    plugins: ["typescript", "jsx"],
    createImportExpressions: true,
  });

  const edits: { start: number; end: number; value: string }[] = [];
  const hidden = join(realpathSync(cwd), ".leglas") + sep;

  function move(ref: StringLiteral) {
    const spec = ref.value;

    if (!/^\.\.?(?:\/|$)/.test(spec)) return;
    const path = spec.split(/[?#]/, 1)[0]!;
    const target = resolve(cwd, dirname(from), path);
    const destination = resolve(cwd, to);

    if (target === destination.replace(/\.[cm]?[jt]sx?$/, "")) {
      throw new Error('The destination would shadow "' + spec + '". Choose another filename.');
    }

    const file = localFile(target);

    if (
      !file ||
      (target + sep).startsWith(join(cwd, ".leglas") + sep) ||
      realpathSync(file).startsWith(hidden)
    ) {
      throw new Error(
        'Cannot keep the import "' + spec + '". Move its dependency into project source first.',
      );
    }

    const next = relative(dirname(destination), target).split(sep).join("/");
    const value = (next.startsWith("../") ? next : "./" + next) + spec.slice(path.length);
    edits.push({ start: ref.start!, end: ref.end!, value: JSON.stringify(value) });
  }

  traverseFast(ast, (node) => {
    const ref = dependency(node);

    if (!ref) return;

    if (ref.type !== "StringLiteral") {
      throw new Error("Use a literal module path so Keep can check the moved import.");
    }

    move(ref);
  });

  const components = ast.program.body
    .flatMap((item) => {
      if (item.type !== "ExportNamedDeclaration") return [];
      const decl = item.declaration;

      if (decl?.type === "FunctionDeclaration" || decl?.type === "ClassDeclaration") {
        return decl.id ? [decl.id.name] : [];
      }

      if (decl?.type === "VariableDeclaration")
        return decl.declarations.flatMap((v) => (v.id.type === "Identifier" ? [v.id.name] : []));

      return [];
    })
    .filter((name) => /^[A-Z]/.test(name));

  if (!components.includes(plan.exportName)) {
    const [component] = components;

    if (!component || components.length !== 1)
      throw new Error(
        "Export one named component or give the destination its existing component name.",
      );
    edits.push({
      start: source.length,
      end: source.length,
      value: "\nexport { " + component + " as " + plan.exportName + " };\n",
    });
  }

  let result = source;

  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    result = result.slice(0, edit.start) + edit.value + result.slice(edit.end);
  }

  parse(result, {
    sourceType: "module",
    plugins: [
      ...(/\.([cm]?ts|tsx)$/.test(to) ? ["typescript" as const] : []),
      ...(/\.(jsx?|tsx)$/.test(to) ? ["jsx" as const] : []),
    ],
  });

  return result;
}
