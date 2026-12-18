import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import ts from 'typescript';

// Exercise real source with isolated dependencies, without API/config/session side effects.
export function loadSource<T>(
	file: URL,
	globals: Record<string, unknown> = {},
	functionNames?: string[],
): T {
	const source = ts.createSourceFile(
		file.pathname,
		readFileSync(file, 'utf8'),
		ts.ScriptTarget.ES2023,
		true,
	);
	const statements = source.statements.filter(statement =>
		functionNames
			? ts.isFunctionDeclaration(statement) &&
			  statement.name &&
			  functionNames.includes(statement.name.text)
			: !ts.isImportDeclaration(statement) &&
			  !ts.isExportDeclaration(statement),
	);
	if (functionNames && statements.length !== functionNames.length) {
		throw new Error(`Missing source function in ${file.pathname}`);
	}
	const code = statements
		.map(statement => statement.getText(source))
		.join('\n');
	const compiled = ts.transpileModule(
		functionNames
			? `${code}\nmodule.exports = {${functionNames.join(',')}};`
			: code,
		{
			compilerOptions: {
				module: ts.ModuleKind.CommonJS,
				target: ts.ScriptTarget.ES2023,
			},
			transformers: {
				before: [
					context => {
						const visit: ts.Visitor = node => {
							if (
								ts.isCallExpression(node) &&
								node.expression.kind === ts.SyntaxKind.ImportKeyword
							) {
								return context.factory.updateCallExpression(
									node,
									context.factory.createIdentifier('mockImport'),
									node.typeArguments,
									node.arguments,
								);
							}
							return ts.visitEachChild(node, visit, context);
						};
						return root => ts.visitNode(root, visit) as ts.SourceFile;
					},
				],
			},
		},
	);
	const module = {exports: {}};
	runInNewContext(compiled.outputText, {
		module,
		exports: module.exports,
		Error,
		TypeError,
		Buffer,
		TextDecoder,
		TextEncoder,
		AbortController,
		setTimeout,
		clearTimeout,
		setInterval,
		clearInterval,
		console: {log() {}, warn() {}, error() {}},
		mockImport: async (specifier: string) => {
			throw new Error(`Unexpected import: ${specifier}`);
		},
		...globals,
	});
	return module.exports as T;
}
