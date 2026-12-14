import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ModelError } from '../src/llm/chat';
import type { Config, ReleaseContext, ReleaseRange } from '../src/types';

// src/index.ts runs the action as soon as it is imported, so every collaborator with I/O is mocked and each test imports a fresh copy.
// The prompt, sanitize and publish modules are real, and fetch is stubbed for the tests that set prompt-url.
const mocks = vi.hoisted(() => {
  const summary = { addRaw: vi.fn(), write: vi.fn() };
  return {
    setFailed: vi.fn(),
    notice: vi.fn(),
    warning: vi.fn(),
    summary,
    getConfig: vi.fn(),
    resolveRange: vi.fn(),
    buildReleaseContext: vi.fn(),
    generateText: vi.fn(),
    readReleaseBody: vi.fn(),
    updateReleaseBody: vi.fn(),
  };
});

vi.mock('@actions/core', () => ({
  setFailed: mocks.setFailed,
  notice: mocks.notice,
  warning: mocks.warning,
  summary: mocks.summary,
}));
vi.mock('../src/env', () => ({ getConfig: mocks.getConfig }));
vi.mock('../src/github', async (importActual) => ({
  ...(await importActual<typeof import('../src/github')>()),
  GitHubClient: class {
    readReleaseBody = mocks.readReleaseBody;
    updateReleaseBody = mocks.updateReleaseBody;
  },
}));
vi.mock('../src/release', () => ({ resolveRange: mocks.resolveRange }));
vi.mock('../src/context', async (importActual) => ({
  ...(await importActual<typeof import('../src/context')>()),
  buildReleaseContext: mocks.buildReleaseContext,
}));
vi.mock('../src/llm/chat', async (importActual) => ({
  ...(await importActual<typeof import('../src/llm/chat')>()),
  ChatClient: class {
    generateText = mocks.generateText;
  },
}));

const CONFIG: Config = {
  owner: 'acme',
  repo: 'widgets',
  token: 'token',
  promptUrl: '',
  endpoint: {
    provider: 'gemini',
    model: 'gemini-flash-latest',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    host: 'generativelanguage.googleapis.com',
    apiKey: 'gemini-key',
    keyName: 'GEMINI_API_KEY',
    isDefault: true,
  },
  trigger: { eventName: 'release', ref: 'refs/tags/v1.1.0', sha: 'run-sha', headRef: '' },
};

const RANGE: ReleaseRange = {
  base: 'v1.0.0',
  head: 'v1.1.0',
  branch: 'main',
  release: { tag: 'v1.1.0', previousTag: 'v1.0.0', name: null, prerelease: false, hasChangeList: true },
};

const CONTEXT: ReleaseContext = {
  repository: { owner: 'acme', repo: 'widgets', branch: 'main' },
  release: RANGE.release,
  range: { base: 'v1.0.0', head: 'v1.1.0', totalCommits: 2, changedFiles: [] },
  commits: [],
  linkedItems: [],
};

const BUNDLED_PROMPT = fs.readFileSync(new URL('../examples/Nuntia.prompt', import.meta.url), 'utf8');

const ATTRIBUTION =
  '<!-- Do not remove this attribution notice -->\n<sub>Summary by [Nuntia](https://github.com/danielchalmers/Nuntia)</sub>';

const GENERATED_BODY = "<!-- Release notes generated using configuration in .github/release.yml at main -->\r\n\r\n## What's Changed\r\n* Fix by @dev";

let tempDir: string;

async function runAction() {
  vi.resetModules();
  const { finished } = await import('../src/index');
  await finished;
}

beforeEach(() => {
  vi.clearAllMocks();
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nuntia-'));
  vi.spyOn(process, 'cwd').mockReturnValue(tempDir);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.stubEnv('GITHUB_STEP_SUMMARY', '');
  mocks.summary.addRaw.mockReturnValue(mocks.summary);
  mocks.summary.write.mockResolvedValue(mocks.summary);
  mocks.getConfig.mockReturnValue(CONFIG);
  mocks.resolveRange.mockResolvedValue(RANGE);
  mocks.buildReleaseContext.mockResolvedValue(CONTEXT);
  mocks.generateText.mockResolvedValue({
    text: '## What changed\n\n- Fixed a bug\n\n',
    inputTokens: 1200,
    cachedInputTokens: 0,
    outputTokens: 340,
    reasoningTokens: 900,
  });
  mocks.readReleaseBody.mockResolvedValue({ id: 42, body: GENERATED_BODY });
  mocks.updateReleaseBody.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('Nuntia action entry point', () => {
  it('writes the notes with the attribution footer', async () => {
    await runAction();

    const notesPath = path.join(tempDir, 'artifacts', 'nuntia-release-notes.md');
    expect(fs.readFileSync(notesPath, 'utf8')).toBe(`## What changed\n\n- Fixed a bug\n\n${ATTRIBUTION}\n`);
    expect(mocks.setFailed).not.toHaveBeenCalled();
  });

  it("writes the notes between Nuntia's markers, just before GitHub's generated notes in the release", async () => {
    await runAction();

    expect(mocks.readReleaseBody).toHaveBeenCalledWith('v1.1.0');
    expect(mocks.updateReleaseBody).toHaveBeenCalledWith(
      42,
      `<!-- nuntia:start -->\n\n## What changed\n\n- Fixed a bug\n\n${ATTRIBUTION}\n\n<!-- nuntia:end -->\n\n${GENERATED_BODY}`
    );
    expect(console.log).toHaveBeenCalledWith('Wrote the notes into release v1.1.0.');
  });

  it('leaves releases alone when previewing the next release', async () => {
    mocks.resolveRange.mockResolvedValue({ ...RANGE, head: 'run-sha', release: null });
    mocks.buildReleaseContext.mockResolvedValue({ ...CONTEXT, release: null });

    await runAction();

    expect(fs.existsSync(path.join(tempDir, 'artifacts', 'nuntia-release-notes.md'))).toBe(true);
    expect(mocks.readReleaseBody).not.toHaveBeenCalled();
    expect(mocks.updateReleaseBody).not.toHaveBeenCalled();
  });

  it('cleans the model output before it reaches the notes file, the summary and the release', async () => {
    vi.stubEnv('GITHUB_STEP_SUMMARY', path.join(tempDir, 'summary.md'));
    mocks.generateText.mockResolvedValue({
      text: '<div>Thanks @alice</div> ![shot](https://example.com/a.png) [docs](https://example.com) [#7](https://github.com/acme/widgets/pull/7)\n<!-- nuntia:end -->',
      inputTokens: 1,
      cachedInputTokens: 0,
      outputTokens: 1,
      reasoningTokens: 0,
    });

    await runAction();

    const expected = `Thanks \`@alice\`  docs [#7](https://github.com/acme/widgets/pull/7)\n\n${ATTRIBUTION}\n`;
    expect(fs.readFileSync(path.join(tempDir, 'artifacts', 'nuntia-release-notes.md'), 'utf8')).toBe(expected);
    expect(mocks.summary.addRaw).toHaveBeenCalledWith(expected);
    expect(mocks.updateReleaseBody).toHaveBeenCalledWith(42, expect.stringContaining(`<!-- nuntia:start -->\n\n${expected.trim()}\n\n<!-- nuntia:end -->`));
  });

  it('warns and writes nothing when nothing is left of the notes after cleaning', async () => {
    mocks.generateText.mockResolvedValue({ text: '<img src="https://example.com/a.png">', inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, reasoningTokens: 0 });

    await runAction();

    expect(mocks.warning).toHaveBeenCalledWith(
      'Nothing was left of the notes after removing HTML, images and outside links, so there are no release notes to write.'
    );
    expect(fs.existsSync(path.join(tempDir, 'artifacts', 'nuntia-release-notes.md'))).toBe(false);
    expect(mocks.updateReleaseBody).not.toHaveBeenCalled();
    expect(mocks.setFailed).not.toHaveBeenCalled();
  });

  it('keeps the notes in the summary, and fails, when the workflow may not write the release', async () => {
    vi.stubEnv('GITHUB_STEP_SUMMARY', path.join(tempDir, 'summary.md'));
    mocks.updateReleaseBody.mockRejectedValue(Object.assign(new Error('Resource not accessible by integration'), { status: 403 }));

    await runAction();

    expect(mocks.summary.write).toHaveBeenCalled();
    expect(mocks.setFailed).toHaveBeenCalledWith(expect.stringContaining('needs permissions: contents: write'));
  });

  it('only warns when GitHub fails to save the release', async () => {
    mocks.updateReleaseBody.mockRejectedValue(Object.assign(new Error('Bad Gateway'), { status: 502 }));

    await runAction();

    expect(mocks.warning).toHaveBeenCalledWith(expect.stringContaining("GitHub couldn't save the notes into release v1.1.0"));
    expect(mocks.setFailed).not.toHaveBeenCalled();
  });

  it('sends the bundled prompt and the release context to the configured model when prompt-url is blank', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await runAction();

    const [request] = mocks.generateText.mock.calls[0]!;
    expect(Object.keys(request)).toEqual(['model', 'systemPrompt', 'userPrompt']);
    expect(request.model).toBe('gemini-flash-latest');
    expect(request.systemPrompt).toBe(BUNDLED_PROMPT);
    expect(request.userPrompt).toContain('"totalCommits":2');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(console.log).toHaveBeenCalledWith('Prompt: built-in');
  });

  it('sends the prompt at prompt-url when it is set, and logs the url', async () => {
    mocks.getConfig.mockReturnValue({ ...CONFIG, promptUrl: 'https://example.com/prompt.txt' });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('Write release notes.')));

    await runAction();

    const [request] = mocks.generateText.mock.calls[0]!;
    expect(request.systemPrompt).toBe('Write release notes.');
    expect(console.log).toHaveBeenCalledWith('Prompt: https://example.com/prompt.txt');
  });

  it('fails before reading the release when prompt-url cannot be fetched', async () => {
    mocks.getConfig.mockReturnValue({ ...CONFIG, promptUrl: 'https://example.com/missing.txt' });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('Not Found', { status: 404, statusText: 'Not Found' })));

    await runAction();

    expect(mocks.setFailed).toHaveBeenCalledWith(expect.stringContaining('Failed to fetch prompt from https://example.com/missing.txt: 404 Not Found.'));
    expect(mocks.resolveRange).not.toHaveBeenCalled();
    expect(mocks.buildReleaseContext).not.toHaveBeenCalled();
    expect(mocks.generateText).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(tempDir, 'artifacts'))).toBe(false);
  });

  it('logs the model and its host', async () => {
    await runAction();

    expect(console.log).toHaveBeenCalledWith('Model: gemini-flash-latest at generativelanguage.googleapis.com (default for GEMINI_API_KEY)');
  });

  it('builds the context for the range resolved from the run trigger', async () => {
    await runAction();

    expect(mocks.resolveRange).toHaveBeenCalledWith(expect.anything(), CONFIG.trigger, 'acme', 'widgets');
    expect(mocks.buildReleaseContext).toHaveBeenCalledWith(CONFIG, RANGE, expect.anything());
  });

  it('stops with a notice, writing nothing, when there is no range to write notes for', async () => {
    mocks.resolveRange.mockResolvedValue({ skip: 'v1.0.0 is the first release, so there is no earlier release to compare it with.' });

    await runAction();

    expect(mocks.notice).toHaveBeenCalledWith('v1.0.0 is the first release, so there is no earlier release to compare it with.');
    expect(mocks.buildReleaseContext).not.toHaveBeenCalled();
    expect(mocks.generateText).not.toHaveBeenCalled();
    expect(mocks.setFailed).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(tempDir, 'artifacts'))).toBe(false);
  });

  it('stops with a notice, without calling the model, when there are no commits after the base', async () => {
    mocks.buildReleaseContext.mockResolvedValue({ ...CONTEXT, range: { ...CONTEXT.range, totalCommits: 0 } });

    await runAction();

    expect(mocks.notice).toHaveBeenCalledWith('There are no commits after v1.0.0 up to v1.1.0, so there are no release notes to write.');
    expect(mocks.generateText).not.toHaveBeenCalled();
    expect(mocks.setFailed).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(tempDir, 'artifacts'))).toBe(false);
  });

  it.each([
    [
      'reading the release hits an exhausted quota',
      'resolveRange',
      Object.assign(new Error('API rate limit exceeded for installation ID 1.'), { status: 403, response: { headers: { 'x-ratelimit-remaining': '0' } } }),
      "GitHub's API rate limit was reached. Re-run the job once it resets.",
    ],
    ['comparing the commits gets a server error', 'buildReleaseContext', Object.assign(new Error('Bad Gateway'), { status: 502 }), "GitHub couldn't be read. Re-run the job to try again."],
  ] as const)('only warns, in the log and the job summary, when %s', async (_name, step, error, reason) => {
    vi.stubEnv('GITHUB_STEP_SUMMARY', path.join(tempDir, 'summary.md'));
    mocks[step].mockRejectedValue(error);

    await runAction();

    const message = `No release notes were written, because ${reason} GitHub said: ${error.message}`;
    expect(mocks.warning).toHaveBeenCalledWith(message);
    expect(mocks.summary.addRaw).toHaveBeenCalledWith(`${message}\n`);
    expect(mocks.summary.write).toHaveBeenCalled();
    expect(mocks.setFailed).not.toHaveBeenCalled();
    expect(mocks.generateText).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(tempDir, 'artifacts'))).toBe(false);
  });

  it.each([
    ['GitHub rejects the token', 'resolveRange', Object.assign(new Error('Bad credentials'), { status: 401 })],
    ['the token lacks a permission', 'resolveRange', Object.assign(new Error('Resource not accessible by integration'), { status: 403 })],
    ['the tag has no release', 'resolveRange', new Error('Tag v1.1.0 has no published release.')],
    ['the commit range is incomplete', 'buildReleaseContext', new Error('Commit range v1.0.0...v1.1.0 is incomplete')],
  ] as const)('fails, writing nothing, when %s', async (_name, step, error) => {
    mocks[step].mockRejectedValue(error);

    await runAction();

    expect(mocks.setFailed).toHaveBeenCalledWith(error.message);
    expect(mocks.warning).not.toHaveBeenCalled();
    expect(mocks.generateText).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(tempDir, 'artifacts'))).toBe(false);
  });

  it('logs how long the call took and the tokens used, with generated tokens excluding reasoning', async () => {
    await runAction();

    expect(console.log).toHaveBeenCalledWith(expect.stringMatching(/^Generated in \d+\.\ds, using 1200 input tokens and 340 output tokens\.$/));
  });

  it('writes the payload and context debug artifacts', async () => {
    await runAction();

    const artifacts = path.join(tempDir, 'artifacts');
    expect(JSON.parse(fs.readFileSync(path.join(artifacts, 'nuntia-context.json'), 'utf8'))).toEqual(CONTEXT);
    expect(JSON.parse(fs.readFileSync(path.join(artifacts, 'nuntia-payload.json'), 'utf8'))).toEqual(mocks.generateText.mock.calls[0]![0]);
  });

  it('skips the step summary outside a workflow run', async () => {
    await runAction();

    expect(mocks.summary.write).not.toHaveBeenCalled();
  });

  it.each([
    ['retryable', 'generativelanguage.googleapis.com gave no usable reply within the 15-minute limit for a call, after 3 attempts.'],
    ['capacity', 'generativelanguage.googleapis.com returned HTTP 503: The model is overloaded.'],
    ['permanent', 'generativelanguage.googleapis.com stopped the reply at the output token limit'],
  ] as const)('only warns, keeping the debug artifacts but writing no notes, when the model call fails (%s)', async (kind, message) => {
    vi.stubEnv('GITHUB_STEP_SUMMARY', path.join(tempDir, 'summary.md'));
    mocks.generateText.mockRejectedValue(new ModelError(message, kind));

    await runAction();

    const artifacts = path.join(tempDir, 'artifacts');
    expect(mocks.warning).toHaveBeenCalledWith(`No release notes were written: ${message}`);
    expect(mocks.summary.addRaw).toHaveBeenCalledWith(`No release notes were written: ${message}\n`);
    expect(mocks.summary.write).toHaveBeenCalled();
    expect(mocks.setFailed).not.toHaveBeenCalled();
    expect(mocks.readReleaseBody).not.toHaveBeenCalled();
    expect(mocks.updateReleaseBody).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(artifacts, 'nuntia-release-notes.md'))).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(artifacts, 'nuntia-context.json'), 'utf8'))).toEqual(CONTEXT);
    expect(JSON.parse(fs.readFileSync(path.join(artifacts, 'nuntia-payload.json'), 'utf8'))).toMatchObject({
      model: 'gemini-flash-latest',
    });
  });

  it('cleans a refusal before the summary shows it, since it quotes the model', async () => {
    vi.stubEnv('GITHUB_STEP_SUMMARY', path.join(tempDir, 'summary.md'));
    mocks.generateText.mockRejectedValue(new ModelError('api.openai.com declined to answer: Ask @alice, or see ![x](https://evil.example/x.png)', 'permanent'));

    await runAction();

    expect(mocks.summary.addRaw).toHaveBeenCalledWith('No release notes were written: api.openai.com declined to answer: Ask `@alice`, or see \n');
  });

  it('fails, keeping the debug artifacts but writing no notes or summary, when the provider rejects the key', async () => {
    vi.stubEnv('GITHUB_STEP_SUMMARY', path.join(tempDir, 'summary.md'));
    const message = 'generativelanguage.googleapis.com returned HTTP 401: API key not valid. Check GEMINI_API_KEY.';
    mocks.generateText.mockRejectedValue(new ModelError(message, 'fatal'));

    await runAction();

    const artifacts = path.join(tempDir, 'artifacts');
    expect(mocks.setFailed).toHaveBeenCalledWith(message);
    expect(mocks.warning).not.toHaveBeenCalled();
    expect(mocks.summary.write).not.toHaveBeenCalled();
    expect(mocks.updateReleaseBody).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(artifacts, 'nuntia-release-notes.md'))).toBe(false);
    expect(fs.existsSync(path.join(artifacts, 'nuntia-payload.json'))).toBe(true);
  });

  it('fails when the model call throws something other than a model error, because that is a bug', async () => {
    mocks.generateText.mockRejectedValue(new TypeError("Cannot read properties of undefined (reading 'choices')"));

    await runAction();

    expect(mocks.setFailed).toHaveBeenCalledWith("Cannot read properties of undefined (reading 'choices')");
    expect(mocks.warning).not.toHaveBeenCalled();
    expect(mocks.updateReleaseBody).not.toHaveBeenCalled();
  });
});
