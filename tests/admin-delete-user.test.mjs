import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

// Exercise the real handler and authorization helpers. Supabase is replaced
// with an in-memory client so no test can delete an actual account.
const sources = new Map(await Promise.all([
  ['file:///api/admin-delete-user.js', '../api/admin-delete-user.ts'],
  ['file:///api/_lib/authAdmin.js', '../api/_lib/authAdmin.ts'],
  ['file:///api/_lib/types.js', '../api/_lib/types.ts'],
].map(async ([id, path]) => [id, await readFile(new URL(path, import.meta.url), 'utf8')])));
const userId = '11111111-1111-4111-8111-111111111111';

async function request(options = {}) {
  const deleted = [];
  const authChecks = [];
  const admin = {
    auth: {
      getUser: async (token) => {
        authChecks.push(token);
        return options.invalidSession
          ? { data: { user: null }, error: new Error('Invalid session') }
          : { data: { user: { id: userId, user_metadata: {} } }, error: null };
      },
      admin: { deleteUser: async (id) => {
        deleted.push(id);
        return { error: options.deleteError ? new Error('Delete failed') : null };
      } },
    },
    from: () => ({ select: () => ({ eq: () => ({ single: async () => ({
      data: { id: userId, username: 'test-admin', role: options.role || 'Admin', status: options.status || 'Active' },
      error: null,
    }) }) }) }),
  };
  const context = vm.createContext({});
  const modules = new Map();
  function getModule(id) {
    if (modules.has(id)) return modules.get(id);
    const module = id === 'file:///api/_lib/supabaseAdmin.js'
      ? new vm.SyntheticModule(['getSupabaseAdmin'], function () {
          this.setExport('getSupabaseAdmin', () => admin);
        }, { context, identifier: id })
      : new vm.SourceTextModule(ts.transpileModule(sources.get(id), {
          compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
        }).outputText, { context, identifier: id });
    modules.set(id, module);
    return module;
  }
  const entry = getModule('file:///api/admin-delete-user.js');
  await entry.link((specifier, parent) => getModule(new URL(specifier, parent.identifier).href));
  await entry.evaluate();
  let status = 200;
  let payload;
  const res = { status(code) { status = code; return this; }, json(value) { payload = value; return this; } };
  await entry.namespace.default({
    method: options.method || 'POST',
    headers: options.token ? { authorization: `Bearer ${options.token}` } : {},
    body: options.body === undefined ? { id: userId } : options.body,
  }, res);
  return { status, payload, deleted, authChecks };
}

for (const [name, options, expected] of [
  ['rejects GET requests', { method: 'GET' }, 405],
  ['rejects missing authentication', {}, 401],
  ['rejects invalid sessions', { token: 'invalid', invalidSession: true }, 401],
  ['rejects a Rep', { token: 'rep', role: 'Rep' }, 403],
  ['rejects a Manager', { token: 'manager', role: 'Manager' }, 403],
  ['rejects inactive Admins', { token: 'inactive', status: 'Inactive' }, 403],
  ['rejects invalid target IDs', { token: 'admin', body: { id: 'invalid' } }, 400],
  ['rejects malformed JSON', { token: 'admin', body: '{' }, 400],
]) {
  test(name, async () => {
    const result = await request(options);
    assert.equal(result.status, expected);
    assert.deepEqual(result.deleted, []);
    if (!options.token) assert.deepEqual(result.authChecks, []);
  });
}

test('allows an authenticated active Admin to delete only the requested ID', async () => {
  const result = await request({ token: 'admin' });
  assert.equal(result.status, 200);
  assert.equal(result.payload.ok, true);
  assert.deepEqual(result.deleted, [userId]);
  assert.deepEqual(result.authChecks, ['admin']);
});

test('reports a deletion failure without reporting success', async () => {
  const result = await request({ token: 'admin', deleteError: true });
  assert.equal(result.status, 400);
  assert.equal(result.payload.error, 'Delete failed');
  assert.equal(result.payload.ok, undefined);
});
