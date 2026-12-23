// Thin git helpers. Every save becomes a restore point when the page folder is a repo.
import { spawnSync } from 'node:child_process';

const git = (cwd, args) => spawnSync('git', args, { cwd, encoding: 'utf8' });

export function isRepo(dir) {
  const r = git(dir, ['rev-parse', '--is-inside-work-tree']);
  return r.status === 0 && r.stdout.trim() === 'true';
}

// Repos without a configured identity still get commits, under a neutral name.
function identityArgs(dir) {
  return git(dir, ['config', 'user.name']).stdout.trim()
    ? []
    : ['-c', 'user.name=page-editor', '-c', 'user.email=page-editor@localhost'];
}

export function commit(dir, files, message) {
  if (!isRepo(dir) || !files.length) return null;
  git(dir, ['add', '--', ...files]);
  const r = git(dir, [...identityArgs(dir), 'commit', '-q', '-m', message, '--', ...files]);
  if (r.status !== 0) return null; // nothing changed
  return git(dir, ['rev-parse', '--short', 'HEAD']).stdout.trim();
}

export function hasOrigin(dir) {
  return isRepo(dir) && git(dir, ['remote']).stdout.split(/\s+/).includes('origin');
}

export function push(dir) {
  if (!hasOrigin(dir)) return { ok: true, skipped: true };
  const r = git(dir, ['push', '-q', 'origin', 'HEAD']);
  return { ok: r.status === 0, output: (r.stdout + r.stderr).trim() };
}
