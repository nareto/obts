import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  rewriteCanvasLinks,
  rewriteMarkdownLinks,
  VaultLinkIndex,
  type LinkRewriteContext
} from '../src/server/nameRepair.js';

type Rename = { from: string; to: string };

type FixtureCase = {
  name: string;
  kind: 'markdown' | 'canvas';
  files: string[];
  renames: Rename[];
  source: string;
  source_new: string;
  text: string;
  expected: string | null;
  count: number;
};

const fixtures: { version: number; cases: FixtureCase[] } = JSON.parse(
  readFileSync(join(process.cwd(), 'tests/fixtures/link-rewrite/cases.json'), 'utf8')
);

function caseContext(entry: FixtureCase): LinkRewriteContext {
  const renames = new Map(entry.renames.map((rename) => [rename.from, rename.to]));
  const map = (path: string) => renames.get(path) ?? path;
  return {
    sourceOld: entry.source,
    sourceNew: entry.source_new,
    oldIndex: new VaultLinkIndex(entry.files),
    newIndex: new VaultLinkIndex(entry.files.map(map)),
    map
  };
}

describe('shared link-rewrite fixtures', () => {
  it('covers every fixture case', () => {
    expect(fixtures.version).toBe(1);
    expect(fixtures.cases.length).toBeGreaterThanOrEqual(9);
  });

  for (const entry of fixtures.cases) {
    it(`agrees with the Bridge port: ${entry.name}`, () => {
      const result =
        entry.kind === 'canvas'
          ? rewriteCanvasLinks(entry.text, new Map(entry.renames.map((rename) => [rename.from, rename.to])))
          : rewriteMarkdownLinks(entry.text, caseContext(entry));
      if (entry.expected === null) {
        expect(result).toBeNull();
        return;
      }
      expect(result?.text).toBe(entry.expected);
      expect(result?.count).toBe(entry.count);
    });
  }
});
