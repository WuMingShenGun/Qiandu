import { chmodSync, mkdirSync } from 'node:fs';
import { isAbsolute, posix, relative, resolve, sep } from 'node:path';
import { DATA_ZONES, type DataZoneName } from '@qiandu/shared';

export interface ResolvedDataPath {
  readonly zone: DataZoneName;
  readonly relativePath: string;
  readonly absolutePath: string;
}

export interface DataDirLayout {
  readonly rootDir: string;
  readonly zones: readonly DataZoneName[];
  zonePath(zone: DataZoneName): string;
  resolveRelative(zone: DataZoneName, ...segments: string[]): ResolvedDataPath;
}

function toPosixRelative(relPath: string): string {
  return relPath.split(sep).join(posix.sep);
}

function isOutsideBase(baseDir: string, candidate: string): boolean {
  const rel = relative(baseDir, candidate);
  return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

export function initializeDataDir(rootDirInput: string): DataDirLayout {
  const rootDir = resolve(rootDirInput);
  mkdirSync(rootDir, { recursive: true });

  for (const zone of DATA_ZONES) {
    const dir = resolve(rootDir, zone);
    if (zone === 'secrets') {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (process.platform !== 'win32') {
        chmodSync(dir, 0o700);
      }
    } else {
      mkdirSync(dir, { recursive: true });
    }
  }

  function zonePath(zone: DataZoneName): string {
    return resolve(rootDir, zone);
  }

  function resolveRelative(
    zone: DataZoneName,
    ...segments: string[]
  ): ResolvedDataPath {
    for (const seg of segments) {
      if (
        isAbsolute(seg) ||
        /^[a-zA-Z]:[\\/]/.test(seg) ||
        seg.includes('\0')
      ) {
        throw new Error(
          `Data path segment must be relative and safe inside zone "${zone}": ${seg}`,
        );
      }
    }

    const base = zonePath(zone);
    const candidate = resolve(base, ...segments);
    if (isOutsideBase(base, candidate)) {
      throw new Error(
        `Resolved path escapes data zone "${zone}": ${segments.join('/')}`,
      );
    }

    const relFromRoot = toPosixRelative(relative(rootDir, candidate));
    return {
      zone,
      relativePath: relFromRoot,
      absolutePath: candidate,
    };
  }

  return {
    rootDir,
    zones: DATA_ZONES,
    zonePath,
    resolveRelative,
  };
}
