import type { Reference, ReferenceSummary, ReferenceType } from './types';

const ISSUE_URL = /https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/(issues|pull)\/(\d+)/gi;
const COMMIT_URL = /https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/commit\/([a-f0-9]{7,40})/gi;
// The owner can't follow a path character, so the end of a file path such as blob/HEAD/CHANGELOG.md#2113 isn't read as the repository HEAD/CHANGELOG.md.
const CROSS_REPO_ISSUE = /(?<![A-Za-z0-9_.\/\\-])\b([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#(\d+)\b/g;
const MERGE_PULL = /\bmerge pull request #(\d+)\b/gi;
const EXPLICIT_PULL = /\b(?:pr|pull request)\s*#(\d+)\b/gi;
const SUBJECT_PULL_SUFFIX = /\(#(\d+)\)\s*$/i;
// An & before the # makes it an HTML character reference such as &#64; or &#8203;, not an issue.
const SHORT_ISSUE = /(?<![A-Za-z0-9_\/&])#(\d+)\b/g;
const COMMIT_SHA = /\b[a-f0-9]{7,40}\b/gi;
const ANY_URL = /https?:\/\/\S+/gi;

function normalizeSha(sha: string): string {
  return sha.trim().toLowerCase();
}

export function resolveKnownSha(prefix: string, knownCommits: ReadonlySet<string>): string | undefined {
  for (const sha of knownCommits) {
    if (sha.startsWith(prefix)) return sha;
  }
  return undefined;
}

// These patterns differ only in what they match and the reference type they imply; they always resolve against the default repo.
const DEFAULT_REPO_PATTERNS: ReadonlyArray<readonly [RegExp, ReferenceType]> = [
  [MERGE_PULL, 'pull'],
  [EXPLICIT_PULL, 'pull'],
  [SHORT_ISSUE, 'issue'],
];

/**
 * Run `onMatch` for every match of a global pattern.
 * lastIndex is reset first so a module-level pattern reused across calls always scans from the start.
 */
function eachMatch(pattern: RegExp, subject: string, onMatch: (match: RegExpExecArray) => void): void {
  pattern.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(subject)) !== null) onMatch(match);
}

export function referenceKey(ref: Reference): string {
  return `${ref.type}:${ref.owner}/${ref.repo}#${ref.id}`;
}

export function extractReferences(
  text: string,
  defaultOwner: string,
  defaultRepo: string,
  knownCommits: ReadonlySet<string> = new Set()
): Reference[] {
  const refs: Reference[] = [];
  const seenCommits = new Set<string>();
  const issueOrPullIndex = new Map<string, number>();

  const addRef = (ref: Reference) => {
    if (ref.type === 'commit') {
      const key = referenceKey(ref);
      if (seenCommits.has(key)) return;
      seenCommits.add(key);
      refs.push(ref);
      return;
    }

    const identity = `${ref.owner}/${ref.repo}#${ref.id}`;
    const existingIndex = issueOrPullIndex.get(identity);
    if (existingIndex !== undefined) {
      // A pull request reference wins over an issue reference to the same number.
      if (ref.type === 'pull') refs[existingIndex] = ref;
      return;
    }

    issueOrPullIndex.set(identity, refs.length);
    refs.push(ref);
  };

  if (!text) return refs;

  const firstLine = text.split(/\r?\n/, 1)[0]?.trim() || '';
  const subjectPullMatch = firstLine.match(SUBJECT_PULL_SUFFIX);
  if (subjectPullMatch?.[1]) {
    addRef({
      type: 'pull',
      owner: defaultOwner,
      repo: defaultRepo,
      id: subjectPullMatch[1],
    });
  }

  eachMatch(ISSUE_URL, text, ([, owner, repo, kind, number]) => {
    if (!owner || !repo || !number || !kind) return;
    addRef({ type: kind === 'pull' ? 'pull' : 'issue', owner, repo, id: number });
  });

  eachMatch(COMMIT_URL, text, ([, owner, repo, sha]) => {
    if (!owner || !repo || !sha) return;
    addRef({ type: 'commit', owner, repo, id: normalizeSha(sha) });
  });

  eachMatch(CROSS_REPO_ISSUE, text, ([, owner, repo, number]) => {
    if (!owner || !repo || !number) return;
    addRef({ type: 'issue', owner, repo, id: number });
  });

  for (const [pattern, type] of DEFAULT_REPO_PATTERNS) {
    eachMatch(pattern, text, ([, number]) => {
      if (!number) return;
      addRef({ type, owner: defaultOwner, repo: defaultRepo, id: number });
    });
  }

  // URLs are blanked out first: the SHAs in commit URLs were matched above, and a SHA in any other link, such as a compare, blob or gist link, is part of that link's address rather than a commit the text refers to.
  eachMatch(COMMIT_SHA, text.replace(ANY_URL, ' '), match => {
    let sha = normalizeSha(match[0]);
    if (!/[a-f]/i.test(sha)) return;
    // A bare short hex run is only trusted when it resolves to a commit already in the release range.
    // Anything else (lockfile hashes, "deadbeef", etc.) is noise that would otherwise trigger a 404 lookup.
    // Full 40-char SHAs are unambiguous and kept.
    if (sha.length < 40) {
      const resolved = resolveKnownSha(sha, knownCommits);
      if (!resolved) return;
      sha = resolved;
    }
    addRef({ type: 'commit', owner: defaultOwner, repo: defaultRepo, id: sha });
  });

  return refs;
}

// GitHub owner and repository names are case-insensitive.
export function isLocalReference(ref: Reference, owner: string, repo: string): boolean {
  return ref.owner.toLowerCase() === owner.toLowerCase() && ref.repo.toLowerCase() === repo.toLowerCase();
}

/**
 * Group references by type for the release context.
 * References in the release repository stay bare (issue/pull numbers, commit SHAs); references to any other repository are qualified the way GitHub autolinks them (`owner/repo#123`, `owner/repo@sha`) so they can't be mistaken for local ones.
 */
export function summarizeReferences(references: Reference[], owner: string, repo: string): ReferenceSummary {
  const issues = new Set<number | string>();
  const pulls = new Set<number | string>();
  const commits = new Set<string>();

  for (const ref of references) {
    const refRepo = `${ref.owner}/${ref.repo}`;
    const isLocal = isLocalReference(ref, owner, repo);
    if (ref.type === 'commit') {
      commits.add(isLocal ? ref.id : `${refRepo}@${ref.id}`);
    } else {
      const id = isLocal ? Number(ref.id) : `${refRepo}#${ref.id}`;
      (ref.type === 'pull' ? pulls : issues).add(id);
    }
  }

  return {
    issues: Array.from(issues),
    pulls: Array.from(pulls),
    commits: Array.from(commits),
  };
}
