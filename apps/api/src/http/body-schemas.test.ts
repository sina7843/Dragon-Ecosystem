import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

/**
 * Static guard: every route body schema is closed. An open one lets a caller put an object
 * where the service expects a string, which MongoDB would read as a query operator.
 */
test('no route accepts an open request body', () => {
  const modules = new URL('../modules/', import.meta.url);
  const routes = readdirSync(modules, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('routes.ts'));
  assert.ok(routes.length > 10, 'the route files were not found');
  for (const file of routes) {
    const source = readFileSync(new URL(file.replaceAll('\\', '/'), modules), 'utf8');
    const open = /\bbody: \{\s*type: 'object',(?:\s*required: \[[^\]]*\],)?\s*additionalProperties: true/.exec(source);
    assert.equal(open, null, `${file} has an open request body`);
  }
});
