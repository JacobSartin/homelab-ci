import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

// Execute the real action shell scripts with stubbed CLIs. On Windows the
// tests use Git for Windows Bash, the same shell GitHub Actions provides.
const bash = process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : 'bash';
const renderScript = fs.readFileSync(path.join(import.meta.dirname, '../actions/flate/render.sh'), 'utf8');
const validateScript = fs.readFileSync(path.join(import.meta.dirname, '../actions/schema/validate.sh'), 'utf8');
const secretsScript = fs.readFileSync(path.join(import.meta.dirname, '../actions/secrets/check.sh'), 'utf8');

function run(script: string, stub: string, env: Record<string, string>, cwd: string): { status: number; output: string } {
  try {
    const output = execFileSync(bash, ['-c', `${stub}\n${script}`], { cwd, env: { ...process.env, ...env }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return { status: 0, output };
  } catch (error) {
    const failure = error as { status: number; stdout: string; stderr: string };
    return { status: failure.status, output: `${failure.stdout}\n${failure.stderr}` };
  }
}

function withTempDir<T>(prefix: string, body: (dir: string) => T): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return body(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Record each flate invocation and emulate its outputs. DIFF_FAILS and
// TEST_FAILS switch the stub into the corresponding failure modes.
const flateStub = `
flate() {
  echo "flate $*" >> "$OUTPUT_DIR/calls.txt"
  [[ -z "$FLATE_BASE" ]] || { echo "FLATE_BASE must be cleared" >&2; return 90; }
  case "$1 $2" in
    "test all") echo "  ⚠ warnings (1)" >&2; echo "    [SOPSUnreadable] Secret a/b: unreadable" >&2; echo "  ✓  HelmRelease  a/b"; echo; echo "  ✓ 1 passed   1s"; [[ "\${TEST_FAILS:-}" == true ]] && return 1; return 0 ;;
    "build all") echo "kind: Deployment" ;;
    "diff all") [[ "\${DIFF_FAILS:-}" == true ]] && return 1; echo "@@ x @@"; echo "+ change" ;;
    "diff images") [[ "\${DIFF_FAILS:-}" == true ]] && return 1; echo '["ghcr.io/a/b:2"]' ;;
    "get images") echo '["ghcr.io/a/b:1","ghcr.io/a/b:2"]' ;;
    *) return 91 ;;
  esac
}
`;

test('render script diffs against the baseline and records every result file', () => {
  withTempDir('render-', dir => {
    const out = path.join(dir, 'out');
    const { status } = run(renderScript, flateStub, { OUTPUT_DIR: out, FLATE_BASE: 'main', FLATE_PATH: 'clusters', RENDER_BASE: 'HEAD^1' }, dir);
    assert.equal(status, 0);
    assert.equal(fs.readFileSync(path.join(out, 'calls.txt'), 'utf8'), [
      'flate test all --path clusters',
      'flate build all --path clusters',
      'flate diff all --path clusters --base HEAD^1 -o github',
      'flate diff images --path clusters --base HEAD^1 -o json',
      '',
    ].join('\n'));
    assert.match(fs.readFileSync(path.join(out, 'test.txt'), 'utf8'), /1 passed/);
    // Warnings arrive on stderr and are kept apart from the result lines.
    assert.doesNotMatch(fs.readFileSync(path.join(out, 'test.txt'), 'utf8'), /warnings/);
    assert.match(fs.readFileSync(path.join(out, 'test-stderr.txt'), 'utf8'), /\[SOPSUnreadable\] Secret a\/b: unreadable/);
    assert.equal(fs.readFileSync(path.join(out, 'rendered.yaml'), 'utf8'), 'kind: Deployment\n');
    assert.match(fs.readFileSync(path.join(out, 'diff.md'), 'utf8'), /\+ change/);
    assert.equal(fs.readFileSync(path.join(out, 'images.json'), 'utf8').trim(), '["ghcr.io/a/b:2"]');
  });
});

test('render script passes every supply file to each flate command', () => {
  withTempDir('render-', dir => {
    const out = path.join(dir, 'out');
    fs.mkdirSync(path.join(dir, 'ci'));
    fs.writeFileSync(path.join(dir, 'ci', 'settings.yaml'), 'kind: Secret\n');
    fs.writeFileSync(path.join(dir, 'ci', 'pools.yaml'), 'kind: Secret\n');
    // Blank lines are skipped.
    const { status } = run(renderScript, flateStub, { OUTPUT_DIR: out, FLATE_BASE: 'main', RENDER_BASE: 'HEAD^1', FLATE_SUPPLY: 'ci/settings.yaml\n\nci/pools.yaml\n' }, dir);
    assert.equal(status, 0);
    const supply = '--supply ci/settings.yaml --supply ci/pools.yaml';
    assert.equal(fs.readFileSync(path.join(out, 'calls.txt'), 'utf8'), [
      `flate test all --path . ${supply}`,
      `flate build all --path . ${supply}`,
      `flate diff all --path . ${supply} --base HEAD^1 -o github`,
      `flate diff images --path . ${supply} --base HEAD^1 -o json`,
      '',
    ].join('\n'));
  });
});

test('render script rejects a missing supply file before rendering', () => {
  withTempDir('render-', dir => {
    const out = path.join(dir, 'out');
    const { status, output } = run(renderScript, flateStub, { OUTPUT_DIR: out, FLATE_BASE: 'main', FLATE_SUPPLY: 'ci/missing.yaml' }, dir);
    assert.equal(status, 1);
    assert.match(output, /Supply file ci\/missing.yaml does not exist/);
    assert.equal(fs.existsSync(path.join(out, 'calls.txt')), false);
  });
});

test('render script lists every image without a baseline', () => {
  withTempDir('render-', dir => {
    const out = path.join(dir, 'out');
    const { status } = run(renderScript, flateStub, { OUTPUT_DIR: out, FLATE_BASE: 'main' }, dir);
    assert.equal(status, 0);
    const calls = fs.readFileSync(path.join(out, 'calls.txt'), 'utf8');
    assert.match(calls, /flate get images --path \. -o json/);
    assert.doesNotMatch(calls, /diff/);
    assert.equal(fs.readFileSync(path.join(out, 'diff.md'), 'utf8'), '');
    assert.match(fs.readFileSync(path.join(out, 'images.json'), 'utf8'), /ghcr\.io\/a\/b:1/);
  });
});

test('render script stops after a failed test so the evaluator reports the failing resources', () => {
  withTempDir('render-', dir => {
    const out = path.join(dir, 'out');
    const { status, output } = run(renderScript, flateStub, { OUTPUT_DIR: out, FLATE_BASE: 'main', RENDER_BASE: 'HEAD^1', TEST_FAILS: 'true' }, dir);
    assert.equal(status, 0);
    assert.match(output, /flate test exited with 1/);
    assert.equal(fs.readFileSync(path.join(out, 'calls.txt'), 'utf8'), 'flate test all --path .\n');
    assert.match(fs.readFileSync(path.join(out, 'test.txt'), 'utf8'), /1 passed/);
    assert.equal(fs.existsSync(path.join(out, 'rendered.yaml')), false);
    assert.equal(fs.readFileSync(path.join(out, 'diff.md'), 'utf8'), '');
    assert.equal(fs.readFileSync(path.join(out, 'images.json'), 'utf8').trim(), '[]');
  });
});

test('render script falls back when the baseline cannot be rendered', () => {
  withTempDir('render-', dir => {
    const out = path.join(dir, 'out');
    const { status, output } = run(renderScript, flateStub, { OUTPUT_DIR: out, FLATE_BASE: 'main', RENDER_BASE: 'HEAD^1', DIFF_FAILS: 'true' }, dir);
    assert.equal(status, 0);
    assert.match(output, /::warning::Flate could not diff against HEAD\^1/);
    assert.match(fs.readFileSync(path.join(out, 'diff.md'), 'utf8'), /Diff unavailable/);
    assert.match(fs.readFileSync(path.join(out, 'images.json'), 'utf8'), /ghcr\.io\/a\/b:1/);
  });
});

test('render script fails when the full tree cannot be built', () => {
  withTempDir('render-', dir => {
    const broken = flateStub.replace('"build all") echo "kind: Deployment" ;;', '"build all") return 1 ;;');
    const { status } = run(renderScript, broken, { OUTPUT_DIR: path.join(dir, 'out'), FLATE_BASE: 'main' }, dir);
    assert.notEqual(status, 0);
  });
});

const kubeconformStub = `
kubeconform() {
  while (( $# > 1 )); do
    case "$1" in
      -skip) echo "skip=$2" >> "$WORK/kubeconform-args.txt"; shift 2 ;;
      -schema-location) echo "schema=$2" >> "$WORK/kubeconform-args.txt"; shift 2 ;;
      *) shift ;;
    esac
  done
  cp "$1" "$WORK/validated.yaml"
  if grep -q 'invalid-host' "$1"; then
    echo "$1 - Ingress bad is invalid: hostname pattern"
    echo "Summary: 2 resources found in 1 file - Valid: 1, Invalid: 1, Errors: 0, Skipped: 0"
    return 1
  fi
  echo "Summary: 2 resources found in 1 file - Valid: 2, Invalid: 0, Errors: 0, Skipped: 0"
}
`;

test('schema script substitutes placeholders and composes the skip list before validating', () => {
  withTempDir('schema-', dir => {
    const rendered = path.join(dir, 'rendered.yaml');
    fs.writeFileSync(rendered, 'host: echo...PLACEHOLDER_BASE_DOMAIN..\nip: ${NAS_IP}\nother: ..PLACEHOLDER_SECRET..\nvar: ${UNKNOWN}\n');
    const report = path.join(dir, 'report.md');
    const { status } = run(validateScript, kubeconformStub, {
      WORK: dir, RENDERED_FILE: rendered, REPORT_FILE: report, KUBERNETES_SCHEMAS: '/schemas', SCHEMA_LOCATION: 'https://schemas.example/{{.Group}}',
      SUBSTITUTIONS: 'BASE_DOMAIN=example.invalid\nNAS_IP=10.0.0.5\n', SKIP_KINDS: 'AutoscalingRunnerSet\ntuppr.home-operations.com/v1alpha1/TalosUpgrade,Foo',
    }, dir);
    assert.equal(status, 0);
    assert.equal(fs.readFileSync(path.join(dir, 'validated.yaml'), 'utf8'), 'host: echo.example.invalid\nip: 10.0.0.5\nother: placeholder\nvar: placeholder\n');
    assert.equal(fs.readFileSync(path.join(dir, 'kubeconform-args.txt'), 'utf8'), 'skip=Secret,ConfigMap,AutoscalingRunnerSet,tuppr.home-operations.com/v1alpha1/TalosUpgrade,Foo\nschema=/schemas\nschema=https://schemas.example/{{.Group}}\n');
    assert.match(fs.readFileSync(report, 'utf8'), /^✅ Kubeconform: 2 resources found in 1 file - Valid: 2/);
  });
});

test('schema script reports invalid resources and rejects malformed substitutions', () => {
  withTempDir('schema-', dir => {
    const rendered = path.join(dir, 'rendered.yaml');
    fs.writeFileSync(rendered, 'host: invalid-host\n');
    const report = path.join(dir, 'report.md');
    const { status } = run(validateScript, kubeconformStub, { WORK: dir, RENDERED_FILE: rendered, REPORT_FILE: report, KUBERNETES_SCHEMAS: '/schemas', SCHEMA_LOCATION: 'x', SUBSTITUTIONS: '' }, dir);
    assert.equal(status, 1);
    const content = fs.readFileSync(report, 'utf8');
    assert.match(content, /^❌ Kubeconform: 2 resources found/);
    assert.match(content, /Ingress bad is invalid: hostname pattern/);
    assert.doesNotMatch(content, /rendered\.yaml - /);
    const malformed = run(validateScript, kubeconformStub, { WORK: dir, RENDERED_FILE: rendered, REPORT_FILE: report, KUBERNETES_SCHEMAS: '/schemas', SCHEMA_LOCATION: 'x', SUBSTITUTIONS: 'bad name=1' }, dir);
    assert.notEqual(malformed.status, 0);
    assert.match(malformed.output, /Invalid substitution name/);
  });
});

// A file counts as encrypted when it carries a sops: block; gitleaks flags LEAK.
const secretsStub = `
sops() { echo "$2" >> "$WORK/sops-calls.txt"; if grep -q '^sops:' "$2"; then echo '{"encrypted":true}'; else echo '{"encrypted":false}'; fi; }
gitleaks() { ! git grep -q LEAK; }
`;

function secretsRepo(dir: string, files: Record<string, string>): void {
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), content);
  }
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['add', '.'], { cwd: dir });
}

test('secrets script checks every file a creation rule or the .sops name selects', () => {
  withTempDir('secrets-', dir => {
    secretsRepo(dir, {
      '.sops.yaml': 'creation_rules:\n  - path_regex: ^apps/.*secret\.ya?ml$\n',
      'apps/a/secret.yaml': 'data: x\nsops: {}\n',
      'apps/a/values.yaml': 'plain: true\n',
      'other/key.sops.json': '{}\nsops:\n',
      'tenant/.sops.yaml': "creation_rules:\n  - path_regex: '^env\.yaml$'\n",
      'tenant/env.yaml': 'sops: {}\n',
    });
    const { status, output } = run(secretsScript, secretsStub, { WORK: dir }, dir);
    assert.equal(status, 0, output);
    assert.match(output, /Checked 3 SOPS file/);
    assert.equal(fs.readFileSync(path.join(dir, 'sops-calls.txt'), 'utf8'), 'apps/a/secret.yaml\nother/key.sops.json\ntenant/env.yaml\n');
  });
});

test('secrets script fails on a plaintext value added to an encrypted Secret', () => {
  withTempDir('secrets-', dir => {
    const enc = 'ENC[AES256_GCM,data:abc,iv:def,tag:ghi,type:str]';
    secretsRepo(dir, {
      'ok.sops.yaml': `kind: Secret\nmetadata:\n  name: ok\nstringData:\n  token: ${enc}\n  empty: ""\nsops:\n  version: 3.13.3\n`,
      'bad.sops.yaml': `kind: Secret\nstringData:\n  token: ${enc}\n  added: by-hand\n---\nkind: Secret\ndata:\n  other: aGFuZA==\nsops:\n  version: 3.13.3\n`,
    });
    const { status, output } = run(secretsScript, secretsStub, { WORK: dir }, dir);
    assert.equal(status, 1);
    assert.match(output, /::error file=bad\.sops\.yaml::Plaintext value in an encrypted file \(added, other\)/);
    assert.doesNotMatch(output, /file=ok\.sops\.yaml/);
    // Only key names reach the log.
    assert.doesNotMatch(output, /by-hand|aGFuZA==/);
  });
});

test('secrets script fails on plaintext SOPS files and gitleaks findings', () => {
  withTempDir('secrets-', dir => {
    secretsRepo(dir, {
      '.sops.yaml': 'creation_rules:\n  - path_regex: secret\.yaml$\n',
      'secret.yaml': 'data: plaintext\n',
      'values.yaml': 'token: LEAK\n',
    });
    const { status, output } = run(secretsScript, secretsStub, { WORK: dir }, dir);
    assert.equal(status, 1);
    assert.match(output, /::error file=secret\.yaml::Not SOPS-encrypted/);
    assert.match(output, /::error::gitleaks found possible secrets/);
  });
});
