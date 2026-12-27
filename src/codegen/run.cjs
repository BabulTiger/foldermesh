'use strict';
/**
 * foldermesh/codegen/run.cjs — deterministic multi-language SDK generator (one language per process).
 * Usage: node src/codegen/run.cjs <outDir> <lang|all|spec> [resourceLimit]
 * Output: writes <outDir>/sdk/<lang>/** (+ <outDir>/spec/openapi.json when lang=all|spec) and prints
 *         one JSON line: {lang, files, lines, resources, endpoints}
 */
const fs = require('fs');
const path = require('path');
const { buildSpec, pascal } = require('./spec.cjs');
const A = require('./emitters-a.cjs');
const B = require('./emitters-b.cjs');

const LANGUAGES = ['javascript', 'typescript', 'python', 'go', 'java', 'csharp', 'php', 'ruby', 'rust', 'kotlin', 'swift', 'dart'];

const outDir = process.argv[2] ? path.resolve(process.argv[2]) : process.cwd();
const which = process.argv[3] || 'all';
const limit = Number(process.argv[4] || 0);

let spec = buildSpec();
if (limit > 0) {
  const keep = spec.resources.slice(0, limit).map((r) => r.name);
  const set = new Set(keep);
  spec = { ...spec, resources: spec.resources.filter((r) => set.has(r.name)), endpoints: spec.endpoints.filter((e) => set.has(e.resource)) };
}

let files = 0, lines = 0;
function write(rel, content) {
  const abs = path.join(outDir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
  files++;
  lines += content.split('\n').length - 1;
}
const epsOf = (r) => spec.endpoints.filter((e) => e.resource === r.name);

function writeSpec() {
  const openapi = {
    openapi: '3.0.3',
    info: { title: spec.name, version: spec.version, description: 'Generated spec (resources x operations).' },
    servers: [{ url: spec.baseUrl }],
    paths: {},
    components: { schemas: {} },
  };
  for (const r of spec.resources) {
    openapi.components.schemas[r.title] = { type: 'object', properties: Object.fromEntries(r.fields.map((f) => [f.name, { type: f.type === 'string[]' ? 'array' : f.type, items: f.type === 'string[]' ? { type: 'string' } : undefined }])) };
  }
  for (const ep of spec.endpoints) {
    openapi.paths[ep.path] = openapi.paths[ep.path] || {};
    const op = {
      operationId: ep.id, summary: ep.summary, tags: [ep.resource],
      parameters: ep.params.map((name) => ({ name, in: ep.idInPath && name === 'id' ? 'path' : 'query', required: name === 'id', schema: { type: name === 'limit' || name === 'offset' ? 'integer' : 'string' } })),
      responses: { '200': { description: 'OK' }, '404': { description: 'Not found' } },
    };
    if (ep.body) op.requestBody = { required: true, content: { 'application/json': { schema: { type: 'object' } } } };
    openapi.paths[ep.path][ep.method.toLowerCase()] = op;
  }
  write('spec/openapi.json', JSON.stringify(openapi, null, 2) + '\n');
  write('spec/endpoints.json', JSON.stringify({ name: spec.name, version: spec.version, resources: spec.resources.length, endpoints: spec.endpoints.length, languages: LANGUAGES, resourceList: spec.resources.map((r) => r.name) }, null, 2) + '\n');
}

const GENS = {
  javascript() {
    write('sdk/javascript/client.js', A.jsClient());
    write('sdk/javascript/index.js', A.jsIndex(spec.resources));
    for (const r of spec.resources) write(`sdk/javascript/resources/${r.name}.js`, A.jsResource(r, epsOf(r)));
    write('sdk/javascript/README.md', `# SDK (JavaScript)\n\nZero-dependency CommonJS client. Resources: ${spec.resources.length} · endpoints: ${spec.endpoints.length}\n`);
  },
  typescript() {
    write('sdk/typescript/client.ts', A.tsClient());
    const idx = ['/* TypeScript SDK index (generated). */'];
    for (const r of spec.resources) idx.push(`export { ${pascal(r.name)}Api } from './resources/${r.name}';`);
    idx.push("export { OmniStackClient, OmniStackError } from './client';");
    write('sdk/typescript/index.ts', idx.join('\n') + '\n');
    for (const r of spec.resources) write(`sdk/typescript/resources/${r.name}.ts`, A.tsResource(r, epsOf(r)));
    write('sdk/typescript/README.md', `# SDK (TypeScript)\n\nTyped fetch client. Resources: ${spec.resources.length} · endpoints: ${spec.endpoints.length}\n`);
  },
  python() {
    write('sdk/python/omnistack/client.py', A.pyClient());
    write('sdk/python/omnistack/__init__.py', A.pyIndex(spec.resources));
    const initLines = ['"""SDK resources package (generated)."""'];
    for (const r of spec.resources) initLines.push(`from .${r.name} import ${pascal(r.name)}Api`);
    write('sdk/python/omnistack/resources/__init__.py', initLines.join('\n') + '\n');
    for (const r of spec.resources) write(`sdk/python/omnistack/resources/${r.name}.py`, A.pyResource(r, epsOf(r)));
    write('sdk/python/pyproject.toml', '[project]\nname = "omnistack-sdk"\nversion = "1.0.0"\ndescription = "Generated Python SDK (stdlib only)"\nrequires-python = ">=3.9"\n');
    write('sdk/python/README.md', `# SDK (Python)\n\nResources: ${spec.resources.length} · endpoints: ${spec.endpoints.length}\n`);
  },
  go() {
    write('sdk/go/go.mod', 'module github.com/BabulTiger/foldermesh/sdk/go\n\ngo 1.22\n');
    write('sdk/go/client.go', A.goClient());
    for (const r of spec.resources) write(`sdk/go/${r.name}.go`, A.goResource(r, epsOf(r)));
    write('sdk/go/README.md', `# SDK (Go)\n\nResources: ${spec.resources.length} · endpoints: ${spec.endpoints.length}\n`);
  },
  java() {
    write('sdk/java/omnistack/sdk/OmniStackClient.java', A.javaClient());
    write('sdk/java/omnistack/sdk/Json.java', A.javaJson());
    for (const r of spec.resources) write(`sdk/java/omnistack/sdk/resources/${pascal(r.name)}Api.java`, A.javaResource(r, epsOf(r)));
    write('sdk/java/README.md', `# SDK (Java)\n\nResources: ${spec.resources.length} · endpoints: ${spec.endpoints.length}\n`);
  },
  csharp() {
    write('sdk/csharp/OmniStackClient.cs', A.csharpClient());
    for (const r of spec.resources) write(`sdk/csharp/resources/${pascal(r.name)}Api.cs`, A.csharpResource(r, epsOf(r)));
    write('sdk/csharp/OmniStack.Sdk.csproj', '<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup>\n    <TargetFramework>net8.0</TargetFramework>\n    <Nullable>enable</Nullable>\n    <ImplicitUsings>enable</ImplicitUsings>\n    <RootNamespace>OmniStack.Sdk</RootNamespace>\n  </PropertyGroup>\n</Project>\n');
    write('sdk/csharp/README.md', `# SDK (C#)\n\nResources: ${spec.resources.length} · endpoints: ${spec.endpoints.length}\n`);
  },
  php() {
    write('sdk/php/src/OmniStackClient.php', B.phpClient());
    for (const r of spec.resources) write(`sdk/php/src/resources/${pascal(r.name)}Api.php`, B.phpResource(r, epsOf(r)));
    write('sdk/php/README.md', `# SDK (PHP)\n\nResources: ${spec.resources.length} · endpoints: ${spec.endpoints.length}\n`);
  },
  ruby() {
    write('sdk/ruby/lib/omnistack_client.rb', B.rubyClient());
    for (const r of spec.resources) write(`sdk/ruby/lib/omnistack/resources/${r.name}.rb`, B.rubyResource(r, epsOf(r)));
    write('sdk/ruby/README.md', `# SDK (Ruby)\n\nResources: ${spec.resources.length} · endpoints: ${spec.endpoints.length}\n`);
  },
  rust() {
    write('sdk/rust/src/client.rs', B.rustClient());
    for (const r of spec.resources) write(`sdk/rust/src/${r.name}.rs`, B.rustResource(r, epsOf(r)));
    write('sdk/rust/src/lib.rs', B.rustLib(spec.resources));
    write('sdk/rust/Cargo.toml', '[package]\nname = "omnistack-sdk"\nversion = "1.0.0"\nedition = "2021"\nlicense = "MIT"\n\n[lib]\npath = "src/lib.rs"\n');
    write('sdk/rust/README.md', `# SDK (Rust)\n\nResources: ${spec.resources.length} · endpoints: ${spec.endpoints.length}\n`);
  },
  kotlin() {
    write('sdk/kotlin/src/main/kotlin/omnistack/sdk/OmniStackClient.kt', B.kotlinClient());
    for (const r of spec.resources) write(`sdk/kotlin/src/main/kotlin/omnistack/sdk/resources/${pascal(r.name)}Api.kt`, B.kotlinResource(r, epsOf(r)));
    write('sdk/kotlin/README.md', `# SDK (Kotlin)\n\nResources: ${spec.resources.length} · endpoints: ${spec.endpoints.length}\n`);
  },
  swift() {
    write('sdk/swift/Sources/OmniStack/OmniStackClient.swift', B.swiftClient());
    for (const r of spec.resources) write(`sdk/swift/Sources/OmniStack/resources/${pascal(r.name)}Api.swift`, B.swiftResource(r, epsOf(r)));
    write('sdk/swift/README.md', `# SDK (Swift)\n\nResources: ${spec.resources.length} · endpoints: ${spec.endpoints.length}\n`);
  },
  dart() {
    write('sdk/dart/lib/client.dart', B.dartClient());
    for (const r of spec.resources) write(`sdk/dart/lib/resources/${r.name}.dart`, B.dartResource(r, epsOf(r)));
    const exp = ['// Generated Dart SDK library.', "export 'client.dart';"];
    for (const r of spec.resources) exp.push(`export 'resources/${r.name}.dart';`);
    write('sdk/dart/lib/omnistack.dart', exp.join('\n') + '\n');
    write('sdk/dart/pubspec.yaml', 'name: omnistack_sdk\nversion: 1.0.0\ndescription: Generated Dart SDK (dart:io only)\nenvironment:\n  sdk: ">=3.0.0 <4.0.0"\n');
    write('sdk/dart/README.md', `# SDK (Dart)\n\nResources: ${spec.resources.length} · endpoints: ${spec.endpoints.length}\n`);
  },
};

try {
  let ran = [];
  if (which === 'spec') { writeSpec(); ran = ['spec']; }
  else if (which === 'all') { writeSpec(); for (const l of LANGUAGES) { GENS[l](); ran.push(l); } }
  else if (GENS[which]) { GENS[which](); ran = [which]; }
  else { console.error(JSON.stringify({ error: 'unknown language: ' + which, languages: LANGUAGES })); process.exit(2); }
  console.log(JSON.stringify({ lang: which, ran, files, lines, resources: spec.resources.length, endpoints: spec.endpoints.length }));
} catch (e) {
  console.error(JSON.stringify({ lang: which, error: String(e && e.stack ? e.stack : e) }));
  process.exit(1);
}
