import { describe, expect, test } from 'vitest';
import { fileKind } from '../runner/file-kinds.mjs';

// Paths that match a stack's notSource rules: build output, generated code and installed packages.
// Any other file there is not source, even under a test folder. A dependency or config file there
// keeps its kind, unless it is under a test folder: then it is a test file.

/** @type {[import('../runner/file-kinds.mjs').Stack, string, import('../runner/file-kinds.mjs').FileKind][]} */
const CASES = [
  ['dotnet', 'src/App/Program.cs', 'source'],
  ['dotnet', 'src/App/bin/Debug/App.cs', 'other'],
  ['dotnet', 'src/App/obj/App.AssemblyInfo.cs', 'other'],
  ['dotnet', 'src/App/Views/Form.g.cs', 'other'],
  ['dotnet', 'src/App/Views/Form.g.i.cs', 'other'],
  ['dotnet', 'src/App/Form.Designer.cs', 'other'],
  ['dotnet', 'src/App/Client.generated.cs', 'other'],
  ['dotnet', 'obj/Foo.Tests/x.cs', 'other'],
  ['dotnet', 'bin/x.csproj', 'dependency'],
  ['dotnet', 'obj/Directory.Packages.props', 'dependency'],
  ['dotnet', 'bin/App.slnx', 'config'],
  ['dotnet', 'obj/Debug.runsettings', 'config'],
  ['dotnet', 'bin/Foo.Tests/x.csproj', 'test'],
  ['typescript', 'src/a.ts', 'source'],
  ['typescript', 'src/types.d.ts', 'other'],
  ['typescript', 'src/types.d.mts', 'other'],
  ['typescript', 'node_modules/pkg/index.js', 'other'],
  ['typescript', 'dist/index.js', 'other'],
  ['typescript', 'coverage/lcov-report/prettify.js', 'other'],
  ['typescript', 'node_modules/pkg/a.test.ts', 'other'],
  ['typescript', 'node_modules/pkg/package.json', 'dependency'],
  ['typescript', 'dist/tsconfig.json', 'config'],
  ['typescript', 'coverage/vite.config.ts', 'config'],
  ['typescript', 'tests/dist/tsconfig.json', 'test'],
];

describe('fileKind on paths that match notSource', () => {
  test.each(CASES)('%s: %s is %s', (stack, file, kind) => {
    expect(fileKind(stack, file)).toBe(kind);
  });
});
