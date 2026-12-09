import * as fs from 'fs';
import { describe, it, expect, vi, afterEach, beforeEach, type MockInstance } from 'vitest';
import { contextMessage, loadPrompt } from '../src/prompt';
import { sanitizeNotes } from '../src/sanitize';
import type { ReleaseContext } from '../src/types';

const PROMPT_URL = 'https://example.com/prompt.txt';
const HINT = 'Check prompt-url, or leave it blank to use the bundled prompt.';

describe('contextMessage', () => {
  const context: ReleaseContext = {
    repository: { owner: 'acme', repo: 'widgets', branch: 'main' },
    release: { tag: 'v1.1.0', previousTag: 'v1.0.0', name: 'Widgets 1.1', prerelease: false, hasChangeList: true },
    range: { base: 'v1.0.0', head: 'v1.1.0', totalCommits: 1, changedFiles: [] },
    commits: [],
    linkedItems: [
      {
        type: 'issue',
        owner: 'acme',
        repo: 'widgets',
        id: '42',
        title: 'Fix flaky cache invalidation',
        labels: ['bug', 'release-note'],
        referencedBy: ['commit:a1b2c3d'],
      },
    ],
  };

  it('sends the complete release context as compact JSON', () => {
    expect(contextMessage(context)).toBe(`=== RELEASE CONTEXT (JSON) ===\n${JSON.stringify(context)}\n`);
  });
});

describe('loadPrompt', () => {
  let warn: MockInstance;

  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  // stubGlobal restores the real fetch in afterEach, including when an assertion throws.
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  // Answers each request with the next result in turn: a response to build, or an error to throw.
  function stubFetch(...results: Array<{ status?: number; statusText?: string; body?: string } | Error>) {
    const fetchMock = vi.fn(async () => {
      const next = results.length > 1 ? results.shift() : results[0];
      if (next === undefined) throw new Error('unexpected request');
      if (next instanceof Error) throw next;
      return new Response(next.body ?? '', { status: next.status ?? 200, statusText: next.statusText ?? '' });
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  // Runs the retry waits on a fake clock, so a test that retries doesn't wait on the real one.
  async function loadWithRetries(promptUrl: string) {
    vi.useFakeTimers();
    const result = loadPrompt(promptUrl).then(
      prompt => ({ prompt }),
      (error: unknown) => ({ error: error instanceof Error ? error.message : String(error) })
    );
    await vi.runAllTimersAsync();
    return result;
  }

  it('uses the prompt bundled from examples/Nuntia.prompt without fetching when the url is blank', async () => {
    const fetchMock = stubFetch();

    const prompt = await loadPrompt('');

    expect(prompt).toEqual({ text: fs.readFileSync(new URL('../examples/Nuntia.prompt', import.meta.url), 'utf8'), source: 'built-in' });
    expect(prompt.text).toContain('You are Nuntia');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('tells the model, for a published release, to skip the H1 and leave out maintenance work', async () => {
    const { text } = await loadPrompt('');

    expect(text).toContain("When `release` is set, the release page already shows its title, so don't write an H1.");
    expect(text).toContain(
      'When `release` is set, leave out build, CI, documentation, test, dependency-update and refactoring work, and anything labeled `skip changelog`.'
    );
  });

  it("asks for changes by area only when GitHub's list isn't already in the release", async () => {
    const { text } = await loadPrompt('');

    expect(text).toContain('release: { tag, previousTag, name, prerelease, hasChangeList }');
    expect(text).toContain("When `release` is null (a preview of the next release) or `release.hasChangeList` is false, GitHub's list isn't there");
    expect(text).toContain('add `## Changes by area`');
  });

  it('gives a major release numbered upgrade steps, and never a minor or patch release', async () => {
    const { text } = await loadPrompt('');

    expect(text).toContain('A major release, where the first number of the version goes up, asks users to change their code.');
    expect(text).toContain('A minor or patch release never gets this section, even when it has breaking changes');
  });

  it("asks for a note on what's worth upgrading for, and a warning only for changes most apps will hit", async () => {
    const { text } = await loadPrompt('');

    expect(text).toContain('A `> [!NOTE]` callout of two or three bullets: the best reasons to upgrade');
    expect(text).toContain('A `> [!WARNING]` callout, only when a change will break or visibly change a typical app that uses the feature');
    expect(text).toContain('neither does a `breaking change` label alone');
    expect(text).toContain('Never invent changes, numbers, names, code or links.');
  });

  it('keeps every bullet short and about one thing', async () => {
    const { text } = await loadPrompt('');

    expect(text).toContain('A NOTE bullet is a fragment of at most 10 words, about one thing, with no period.');
    expect(text).toContain('A WARNING bullet is at most 15 words before its link.');
    expect(text).toContain('Never join two facts with "and", "while" or a semicolon.');
  });

  it('fetches the prompt from the url with a timeout', async () => {
    const fetchMock = stubFetch({ body: 'Test prompt content' });

    const prompt = await loadPrompt(PROMPT_URL);

    expect(prompt).toEqual({ text: 'Test prompt content', source: PROMPT_URL });
    expect(fetchMock).toHaveBeenCalledWith(PROMPT_URL, { signal: expect.any(AbortSignal) });
  });

  it.each([400, 401, 403, 404])('fails at once on HTTP %i, which retrying cannot fix', async (status) => {
    const fetchMock = stubFetch({ status, statusText: 'Nope', body: 'Missing prompt' });

    await expect(loadPrompt(PROMPT_URL)).rejects.toThrow(`Failed to fetch prompt from ${PROMPT_URL}: ${status} Nope. ${HINT}`);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('fails at once when the prompt is blank', async () => {
    const fetchMock = stubFetch({ body: ' \n\t ' });

    await expect(loadPrompt(PROMPT_URL)).rejects.toThrow(`Prompt at ${PROMPT_URL} is empty. ${HINT}`);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([408, 429, 500, 502, 503])('retries HTTP %i, and uses the prompt once it arrives', async (status) => {
    const fetchMock = stubFetch({ status, statusText: 'Busy' }, { body: 'Test prompt content' });

    const result = await loadWithRetries(PROMPT_URL);

    expect(result).toEqual({ prompt: { text: 'Test prompt content', source: PROMPT_URL } });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith(`Failed to fetch prompt from ${PROMPT_URL}; retrying in 5s: ${status} Busy`);
  });

  it('retries a network failure, naming its cause', async () => {
    const fetchMock = stubFetch(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }), { body: 'Test prompt content' });

    const result = await loadWithRetries(PROMPT_URL);

    expect(result).toEqual({ prompt: { text: 'Test prompt content', source: PROMPT_URL } });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('fetch failed (ECONNRESET)'));
  });

  it('gives up after three attempts, naming the last failure', async () => {
    const fetchMock = stubFetch({ status: 503, statusText: 'Service Unavailable' });

    const result = await loadWithRetries(PROMPT_URL);

    expect(result).toEqual({ error: `Failed to fetch prompt from ${PROMPT_URL} after 3 attempts: 503 Service Unavailable. ${HINT}` });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('retries a request that times out, and says so when it keeps timing out', async () => {
    const fetchMock = stubFetch(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));

    const result = await loadWithRetries(PROMPT_URL);

    expect(result).toEqual({ error: `Failed to fetch prompt from ${PROMPT_URL} after 3 attempts: no response within 30s. ${HINT}` });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});

// The worked examples teach the model what to write, so they have to be notes that Nuntia would publish exactly as they are.
describe("the bundled prompt's worked examples", () => {
  async function examples(): Promise<string[]> {
    const { text } = await loadPrompt('');
    return [...text.matchAll(/^=== EXAMPLE NOTES ===\n([\s\S]*?)\n=== END OF EXAMPLE NOTES ===$/gm)].map(match => match[1]!);
  }

  // The bullets of one callout, without their `> - ` prefix.
  function callout(notes: string, kind: 'NOTE' | 'WARNING'): string[] {
    const block = notes.split(`> [!${kind}]\n`)[1]?.split('\n\n')[0] ?? '';
    return block.split('\n').filter(line => line.startsWith('> - ')).map(line => line.slice(4));
  }

  it('come through cleaning unchanged', async () => {
    const notes = await examples();

    expect(notes.length).toBeGreaterThanOrEqual(2);
    for (const example of notes) expect(sanitizeNotes(example, 'MudBlazor', 'MudBlazor')).toBe(example);
  });

  it("are shaped for a published release that already has GitHub's list", async () => {
    for (const example of await examples()) {
      expect(example).not.toMatch(/^#/m);
      expect(example).not.toContain('## Changes by area');
    }
  });

  it('open with a note of 2-3 short bullets that link nothing', async () => {
    for (const example of await examples()) {
      const bullets = callout(example, 'NOTE');

      expect(example).toMatch(/^> \[!NOTE\]\n/);
      expect(bullets.length).toBeGreaterThanOrEqual(2);
      expect(bullets.length).toBeLessThanOrEqual(3);
      for (const bullet of bullets) {
        expect(bullet.split(/\s+/).length).toBeLessThanOrEqual(10);
        expect(bullet).not.toContain('](');
      }
    }
  });

  it('end each warning bullet with a link to its pull request, and warn about two changes at most', async () => {
    const reference = String.raw`\(\[#\d+\]\(https://github\.com/MudBlazor/MudBlazor/pull/\d+\)\)`;
    const warned = (await examples()).filter(example => example.includes('> [!WARNING]'));

    expect(warned.length).toBeGreaterThan(0);
    for (const example of warned) {
      const bullets = callout(example, 'WARNING');

      expect(bullets.length).toBeGreaterThanOrEqual(1);
      expect(bullets.length).toBeLessThanOrEqual(2);
      for (const bullet of bullets) expect(bullet).toMatch(new RegExp(`${reference}$`));
    }
  });
});
