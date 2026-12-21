import { isBuiltin } from "node:module";
import ts from "typescript";
import type { Read, Violation } from "./index.ts";

/**
 * What ships must install (deploy/staging/Dockerfile installs with --prod): code that runs in production may import
 * only its own package's `dependencies`. Tests and CI install the development packages too, so an import listed only
 * there passes everything and then stops the service from starting.
 */

/** Tests, and the helpers and benchmarks only they and developers run: these may use development packages. */
export const TEST_CODE = /\.test\.[cm]?[jt]sx?$|(^|[/-])(testing|testkit|harness|fuzz)\.[cm]?[jt]sx?$|\/bench\//;
/** The same helpers as other code names them, with or without an extension: "./testing.ts", "@workspace/db/testing". */
const TEST_SPECIFIER = /(^|[/-])(testing|testkit|harness|fuzz)(\.[cm]?[jt]sx?)?$|\/bench\/|\.test(\.[cm]?[jt]sx?)?$/;

const SHIPPED = /^((?:apps|packages)\/[^/]+)\/src\/.*\.[cm]?[jt]sx?$/;

export const NOT_INSTALLED = "production installs only `dependencies`; list it there in this package's package.json";
export const TEST_ONLY = "code that ships can't use test helpers, whose packages production doesn't install";

export type RuntimeImport = { specifier: string; line: number };

const isResolver = (e: ts.Expression): boolean =>
  e.kind === ts.SyntaxKind.ImportKeyword ||
  (ts.isIdentifier(e) && e.text === "require") ||
  (ts.isPropertyAccessExpression(e) && e.name.text === "resolve" && (ts.isMetaProperty(e.expression) || (ts.isIdentifier(e.expression) && e.expression.text === "require")));

/** The modules a file loads when it runs. Type-only imports are erased; `import { type A }` still loads its module. */
export function runtimeImports(file: string, content: string): RuntimeImport[] {
  const source = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, false, /x$/.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const found: RuntimeImport[] = [];
  const add = (node: ts.Node | undefined) => {
    if (node !== undefined && ts.isStringLiteralLike(node)) found.push({ specifier: node.text, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1 });
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      if (node.importClause?.isTypeOnly !== true) add(node.moduleSpecifier);
    } else if (ts.isExportDeclaration(node)) {
      if (!node.isTypeOnly) add(node.moduleSpecifier);
    } else if (ts.isCallExpression(node) && isResolver(node.expression)) add(node.arguments[0]);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/**
 * Anything that might name a module to load, types, comments and strings included: a quick first look, so that only a
 * file with something to report is parsed. It must find at least what `runtimeImports` does.
 */
const MAYBE = /\b(?:from|import|require|resolve)\b(?:\s|\(|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*(["'`])([^"'`\n]+)\1/g;
export const mightLoad = (content: string): string[] => [...content.matchAll(MAYBE)].map((m) => m[2] as string);

/** The package a specifier names, or null for a file, a package's own "#" import or one of Node's modules. */
export function packageOf(specifier: string): string | null {
  if (/^[./#]/.test(specifier) || isBuiltin(specifier)) return null;
  return specifier.split("/", specifier.startsWith("@") ? 2 : 1).join("/");
}

/** What a package has when installed for production: its dependencies, optional and peer ones included, and itself. */
export function installedFor(manifest: string): Set<string> {
  const m = JSON.parse(manifest) as { name?: string } & Record<"dependencies" | "optionalDependencies" | "peerDependencies", Record<string, string> | undefined>;
  return new Set([...(m.name === undefined ? [] : [m.name]), ...Object.keys({ ...m.dependencies, ...m.optionalDependencies, ...m.peerDependencies })]);
}

export function checkRuntime(files: string[], read: Read): Violation[] {
  const manifests = new Map<string, Set<string>>();
  const violations: Violation[] = [];
  for (const file of files) {
    const dir = SHIPPED.exec(file)?.[1];
    if (dir === undefined || TEST_CODE.test(file)) continue;
    const content = read(file);
    if (content === undefined) continue;
    let installed = manifests.get(dir);
    if (installed === undefined) manifests.set(dir, (installed = installedFor(read(`${dir}/package.json`) ?? "{}")));
    const has = installed;
    const wrong = (specifier: string) => {
      if (TEST_SPECIFIER.test(specifier)) return { rule: "test-helper", why: TEST_ONLY };
      const name = packageOf(specifier);
      return name === null || has.has(name) ? null : { rule: "dependency", why: NOT_INSTALLED };
    };
    if (!mightLoad(content).some((specifier) => wrong(specifier) !== null)) continue;
    for (const { specifier, line } of runtimeImports(file, content)) {
      const problem = wrong(specifier);
      if (problem !== null) violations.push({ file, line, specifier, ...problem });
    }
  }
  return violations;
}
