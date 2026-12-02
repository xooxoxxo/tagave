/**
 * Architecture boundary tests for `packages/web/src/`.
 *
 * Enforces the layered feature-domain topology:
 *   lib/       -> pure utilities, API/auth clients, shared hooks & prefs
 *                 (NEVER imports from ui/, features/, or app/)
 *   ui/        -> pure design-system primitives, styles, adaptive & themes
 *                 (NEVER imports from features/ or app/)
 *   features/* -> cohesive domain slices (may import ui/, lib/, app/access, or
 *                 cross-feature public modules; NEVER another feature's CSS module)
 *   app/       -> shell, router, routing, global chrome & access wrappers
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = fileURLToPath(new URL('./', import.meta.url));
const toPosix = (p: string) => p.split(sep).join('/');

function walk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = resolve(dir, entry.name);
    return entry.isDirectory() ? walk(full) : [full];
  });
}

/** Extract static and dynamic local import specifiers from a TS/TSX source file. */
function localImports(file: string): string[] {
  const source = readFileSync(file, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
  const specs: string[] = [];
  const re = /(?:from\s+|import\s*\(\s*|import\s+)(['"])([^'"]+)\1/g;
  for (const m of source.matchAll(re)) {
    const spec = m[2]!;
    if (spec.startsWith('.') || spec.startsWith('@/')) specs.push(spec);
  }
  return specs;
}

function resolveToSrcRel(fromFile: string, spec: string): string {
  if (spec.startsWith('@/')) return spec.slice(2);
  return toPosix(relative(SRC, resolve(dirname(fromFile), spec)));
}

function prodFiles(subdir: string): string[] {
  return walk(resolve(SRC, subdir)).filter(
    (f) => /\.(ts|tsx)$/.test(f) && !/\.(test|stories)\.tsx?$/.test(f),
  );
}

describe('web architecture boundaries', () => {
  it('has migrated away from flat legacy top-level folders', () => {
    for (const legacy of ['pages', 'components', 'hooks', 'services', 'utils', 'player', 'adaptive', 'themes', 'styles', 'routing']) {
      expect(existsSync(resolve(SRC, legacy)), `legacy folder src/${legacy} should not exist`).toBe(false);
    }
  });

  it('src/ui/** never imports from src/features/** or src/app/**', () => {
    const files = prodFiles('ui');
    expect(files.length).toBeGreaterThan(20);
    const violations: string[] = [];
    for (const file of files) {
      const from = toPosix(relative(SRC, file));
      for (const spec of localImports(file)) {
        const target = resolveToSrcRel(file, spec);
        if (target.startsWith('features/') || target.startsWith('app/')) {
          violations.push(`${from} -> ${target}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('src/lib/** never imports from src/features/**, src/app/**, or src/ui/**', () => {
    const files = prodFiles('lib');
    expect(files.length).toBeGreaterThan(20);
    const violations: string[] = [];
    for (const file of files) {
      const from = toPosix(relative(SRC, file));
      for (const spec of localImports(file)) {
        const target = resolveToSrcRel(file, spec);
        if (target.startsWith('features/') || target.startsWith('app/') || target.startsWith('ui/')) {
          violations.push(`${from} -> ${target}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('features/<A> never imports another feature CSS module directly', () => {
    const files = prodFiles('features');
    expect(files.length).toBeGreaterThan(100);
    const violations: string[] = [];
    for (const file of files) {
      const from = toPosix(relative(SRC, file));
      const myFeature = from.split('/')[1];
      for (const spec of localImports(file)) {
        if (!spec.endsWith('.module.css')) continue;
        const target = resolveToSrcRel(file, spec);
        if (target.startsWith('features/')) {
          const targetFeature = target.split('/')[1];
          if (targetFeature !== myFeature) {
            violations.push(`${from} -> ${target}`);
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });
});
