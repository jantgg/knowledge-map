import test from 'node:test';
import assert from 'node:assert/strict';
import { collectPython, pythonImports } from '../src/adapters/python.mjs';
import { detectAdapters } from '../src/adapters/index.mjs';

const collect = entries => collectPython({ files: new Map(entries) });
const edges = result => result.edges.map(e => `${e.source.slice(5)} -> ${e.target.slice(5)}`).sort();
const brief = source => pythonImports(source).map(i => `${i.line}:${'.'.repeat(i.level)}${i.module.join('.')}${i.names ? ` [${i.names.join(',')}]` : ''}`);

test('reads every import form, including multi-line, continuations, ; and one-line compound statements', () => {
  assert.deepEqual(brief([
    'import os, a.b as c, d',
    'from x.y import (a,',
    '    b,  # note',
    ')',
    'from . import p, q',
    'from .. import r',
    'from ...pkg.mod import *',
    'from \\',
    '  z import w',
    'a = 1; import semi',
    'if TYPE_CHECKING: import typed',
    'try:',
    '    import fast',
    'except ImportError:',
    '    import slow',
    'def f():',
    '    from inner import g',
  ].join('\n')), [
    '1:os', '1:a.b', '1:d', '2:x.y [a,b]', '5:. [p,q]', '6:.. [r]', '7:...pkg.mod [*]', '8:z [w]',
    '10:semi', '11:typed', '13:fast', '15:slow', '17:inner [g]',
  ]);
});

test('strings, docstrings, comments and non-import uses of from/import are ignored', () => {
  assert.deepEqual(brief([
    '"""',
    'import fake_doc',
    'from fake import x',
    '"""',
    "s = r'import raw'; t = b\"from b import c\"; u = f'{x} import f'",
    "v = rb'''",
    'import fake_rb',
    "'''",
    '# import commented',
    'def gen():',
    '    yield from items',
    '    raise Error from err',
    'importlib.import_module("dynamic")',
    '__import__("dunder")',
    'x = ...',
    'import real',
  ].join('\n')), ['16:real']);
});

test('resolves packages, submodules vs attributes and relative levels; no self or external edges', () => {
  const result = collect([
    ['app/__init__.py', ''],
    ['app/main.py', 'import os\nfrom app import models, VERSION\nfrom app.services.billing import charge\nimport app.services\nfrom . import utils\nfrom .services import billing\nimport requests\n'],
    ['app/models.py', 'from .missing import x\n'],
    ['app/utils.py', 'from .. import outside\n'],
    ['app/services/__init__.py', 'from .billing import *\n'],
    ['app/services/billing.py', 'from ..models import Model\nfrom ... import escape\n'],
  ]);
  assert.deepEqual(edges(result), [
    'app/main.py -> app/__init__.py',
    'app/main.py -> app/models.py',
    'app/main.py -> app/services/__init__.py',
    'app/main.py -> app/services/billing.py', // line 3
    'app/main.py -> app/services/billing.py', // line 6
    'app/main.py -> app/utils.py',
    'app/services/__init__.py -> app/services/billing.py',
    'app/services/billing.py -> app/models.py',
  ]);
  assert.deepEqual(result.diagnostics.map(d => `${d.code} ${d.path} ${d.specifier}`).sort(), [
    'unresolved-relative-import app/models.py .missing',
    'unresolved-relative-import app/services/billing.py ...',
    'unresolved-relative-import app/utils.py ..',
  ]);
});

test('a module named like the stdlib inside a package does not capture absolute imports', () => {
  const result = collect([
    ['pkg/__init__.py', ''],
    ['pkg/logging.py', ''],
    ['pkg/utils.py', 'import logging\nfrom pkg import logging as log\n'],
  ]);
  assert.deepEqual(edges(result), ['pkg/utils.py -> pkg/logging.py']);
  assert.equal(result.edges[0].line, 2);
});

test('src/ layout, script folders without __init__.py and per-service roots in a monorepo', () => {
  const result = collect([
    ['src/lib/__init__.py', ''],
    ['src/lib/core.py', ''],
    ['tests/test_core.py', 'from lib.core import run\nimport helpers\n'],
    ['tests/helpers.py', ''],
    ['services/api/app/__init__.py', ''],
    ['services/api/app/routes.py', 'from app import db\n'],
    ['services/api/app/db.py', ''],
    ['services/worker/app/__init__.py', ''],
    ['services/worker/app/db.py', ''],
    ['services/worker/app/jobs.py', 'from app.db import session\n'],
    ['scripts/report.py', 'from app import db\n'],
  ]);
  assert.deepEqual(edges(result), [
    'services/api/app/routes.py -> services/api/app/db.py',
    'services/worker/app/jobs.py -> services/worker/app/db.py',
    'tests/test_core.py -> src/lib/core.py',
    'tests/test_core.py -> tests/helpers.py',
  ]);
  // From outside both services, `app` is ambiguous: reported, not guessed.
  assert.deepEqual(result.diagnostics.map(d => `${d.code} ${d.path}`), ['ambiguous-import scripts/report.py']);
});

test('python is detected from .py files, after the historical adapters', () => {
  assert.deepEqual(detectAdapters(new Map([['a.py', ''], ['b.ts', ''], ['README.md', '']])), ['typescript', 'documentation', 'python']);
});

test('loose modules in other folders never capture imports; backend/app without __init__.py still resolves', () => {
  const result = collect([
    ['app/__init__.py', ''],
    ['app/main.py', 'import types\nimport mock\n'],
    ['scripts/types.py', ''],
    ['tests/mock.py', ''],
    ['backend/app/main.py', 'from app.models import User\nimport app.db\n'],
    ['backend/app/models.py', ''],
    ['backend/app/db.py', ''],
  ]);
  assert.deepEqual(edges(result), ['backend/app/main.py -> backend/app/db.py', 'backend/app/main.py -> backend/app/models.py']);
  assert.deepEqual(result.diagnostics, []);
});

test('backslash continuations also work with CRLF line endings', () => {
  assert.deepEqual(brief('from \\\r\n  a import b\r\nimport c\r\n'), ['1:a [b]', '3:c']);
});
