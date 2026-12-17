import { test, expect } from '@playwright/test';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');

/**
 * What a user ends up with, as opposed to what the code does.
 *
 * Every test in this repo until now checked behaviour once the extension was already
 * running. None checked that a person could get it running, and that is where it actually
 * broke: the GitHub source zip was downloaded instead of the release asset, and Chrome
 * accepted it. No error, no warning, card shown as enabled — and no service worker, so the
 * extension was inert. It was downloaded twice, which is what a silent failure buys you.
 *
 * The root manifest cannot be made loadable (crxjs needs it, and it points at TypeScript),
 * so the next best thing is to make the mistake legible. These assertions hold that in
 * place from both ends.
 */

const readJson = (p: string) => JSON.parse(fs.readFileSync(p, 'utf8'));

const PRODUCT_NAME = 'D7 Admin Proxy UI';

test.describe('the source manifest', () => {
  test('names itself as unloadable rather than as the product', () => {
    /**
     * If this ever reads like a real extension name again, loading the repo root goes
     * back to looking like a successful install.
     */
     const manifest = readJson(path.join(ROOT, 'manifest.json'));
    expect(manifest.name).not.toBe(PRODUCT_NAME);
    expect(manifest.name).toMatch(/do not load/i);
    // Useless as a warning if it does not say what to do instead.
    expect(manifest.name).toMatch(/dist/);
    // Chrome truncates long names in chrome://extensions; a warning nobody can read is
    // not a warning.
    expect(manifest.name.length).toBeLessThanOrEqual(45);
  });

  test('still points at TypeScript, which is why it cannot be loaded', () => {
    // The premise of the warning. If these ever become .js, the root folder might be
    // loadable and the warning would be actively misleading.
    const manifest = readJson(path.join(ROOT, 'manifest.json'));
    expect(manifest.background.service_worker).toMatch(/\.ts$/);
    expect(manifest.content_scripts[0].js[0]).toMatch(/\.tsx?$/);
  });

  test('runs on, and reaches, Columbia pages over https only', () => {
    /**
     * Security scan 2026-10-30 (F2, F3). `*://` also matched plain http, so a page someone on
     * the same network served at http://<a Columbia host>/node/add/... got the panel, and the
     * panel was given that person's Varys drafts. Every Columbia site redirects to https, so
     * http has no legitimate use here.
     */
    const manifest = readJson(path.join(ROOT, 'manifest.json'));
    const patterns = [
      ...manifest.host_permissions,
      ...manifest.content_scripts.flatMap((cs: { matches: string[] }) => cs.matches),
    ];
    for (const pattern of patterns) expect(pattern, pattern).toMatch(/^https:\/\//);
  });
});

test.describe('the built extension', () => {
  const DIST = path.join(ROOT, 'dist');

  test.skip(() => !fs.existsSync(path.join(DIST, 'manifest.json')),
    'no dist/ — run npm run build');

  test('carries the real product name, not the warning', () => {
    /**
     * The other half. vite.config.ts reattaches the name for the build; without that
     * override every user would install something called "DO NOT LOAD".
     */
    const manifest = readJson(path.join(DIST, 'manifest.json'));
    expect(manifest.name).toBe(PRODUCT_NAME);
    expect(manifest.name).not.toMatch(/do not load/i);
  });

  test('points at files that exist and that Chrome can execute', () => {
    /**
     * The actual load failure, checked directly: Chrome needs every referenced path to
     * exist and to be JavaScript. Cheaper than launching a browser and it fails for a
     * readable reason.
     */
    const manifest = readJson(path.join(DIST, 'manifest.json'));
    const referenced: string[] = [
      manifest.background.service_worker,
      ...manifest.content_scripts.flatMap((cs: { js: string[] }) => cs.js),
      manifest.action.default_popup,
    ];

    for (const rel of referenced) {
      expect(fs.existsSync(path.join(DIST, rel)), `${rel} is missing from dist/`).toBe(true);
      expect(rel, `${rel} is not something Chrome can run`).toMatch(/\.(js|html)$/);
    }
  });

  test('version matches package.json, so the update check is meaningful', () => {
    // latest.json is compared against chrome.runtime.getManifest().version. Drift here
    // means the notifier either never fires or fires forever.
    const manifest = readJson(path.join(DIST, 'manifest.json'));
    const pkg = readJson(path.join(ROOT, 'package.json'));
    expect(manifest.version).toBe(pkg.version);
  });
});

test.describe('Chrome Web Store readiness', () => {
  const DIST = path.join(ROOT, 'dist');

  test.skip(() => !fs.existsSync(path.join(DIST, 'manifest.json')),
    'no dist/ — run npm run build');

  /**
   * The store rejects a submission with no 128px icon, and Chrome falls back to a grey
   * letter tile without one. This extension shipped for two releases with no `icons` key
   * and no image file anywhere in the repo, which nobody noticed because the fallback
   * looks like a deliberate choice.
   */
  test('declares every icon size, in both places Chrome reads them', () => {
    const manifest = readJson(path.join(DIST, 'manifest.json'));
    for (const size of ['16', '32', '48', '128']) {
      expect(manifest.icons?.[size], `icons.${size} missing`).toBeTruthy();
      expect(manifest.action?.default_icon?.[size], `action.default_icon.${size} missing`)
        .toBeTruthy();
    }
  });

  test('every declared icon exists in the build at its stated size', async () => {
    /**
     * Declaring a path is not the same as shipping the file. The icons live in public/,
     * which Vite copies to the extension root — a build change that dropped publicDir
     * would leave the manifest pointing at four missing files, and Chrome reports that
     * only as a silent fallback to the grey tile.
     *
     * The dimensions are read from the PNG header rather than trusted: a 128px file
     * named icon-16.png would pass an existence check and fail review.
     */
    const manifest = readJson(path.join(DIST, 'manifest.json'));
    for (const [size, rel] of Object.entries(manifest.icons as Record<string, string>)) {
      const file = path.join(DIST, rel);
      expect(fs.existsSync(file), `${rel} is declared but missing`).toBe(true);
      // PNG: width and height are big-endian uint32 at byte offsets 16 and 20.
      const header = fs.readFileSync(file).subarray(0, 24);
      expect(header.subarray(1, 4).toString(), `${rel} is not a PNG`).toBe('PNG');
      expect(header.readUInt32BE(16), `${rel} width`).toBe(Number(size));
      expect(header.readUInt32BE(20), `${rel} height`).toBe(Number(size));
    }
  });

  test('the content script asks for no broader access than the admin paths', () => {
    /**
     * The file:// match was removed for the store submission: it handed the content
     * script every local file on the machine, for a feature normal use never touches.
     * (Written out in prose rather than as the literal pattern, because the pattern
     * contains the sequence that ends a block comment — which is exactly how this test
     * file first failed to parse at all.)
     *
     * Asserted rather than trusted, because a broad match pattern is the single easiest
     * thing to reintroduce while debugging and the hardest to notice afterwards — and
     * here it would be a permission escalation shipped to every installed copy.
     */
    const manifest = readJson(path.join(DIST, 'manifest.json'));
    const matches: string[] = manifest.content_scripts.flatMap(
      (cs: { matches: string[] }) => cs.matches);

    expect(matches).not.toContain('file://*/*');
    for (const pattern of matches) {
      // https only (security scan 2026-10-30, F2/F3): an http page on a Columbia host is
      // whatever someone on the network chose to serve.
      expect(pattern, `${pattern} is not an https pattern`).toMatch(/^https:\/\//);
      expect(pattern, `${pattern} does not restrict the path`)
        .toMatch(/\/(admin|node)\/\*$/);
    }
  });

  test('requests no host permission beyond the Columbia domains', () => {
    // The always-granted set. The importer's *://*/* is OPTIONAL and requested at
    // runtime per origin, which is the distinction a reviewer cares about.
    const manifest = readJson(path.join(DIST, 'manifest.json'));
    for (const pattern of manifest.host_permissions as string[]) {
      expect(pattern).toMatch(/^https:\/\/\*\.(columbia\.edu|columbiadoctors\.org|columbia-lyme\.org)\//);
    }
    expect(manifest.optional_host_permissions).toContain('*://*/*');
    expect(manifest.host_permissions).not.toContain('*://*/*');
  });

  test('lets only the Varys app message the extension, and never localhost', () => {
    /**
     * externally_connectable is what lets a web page call chrome.runtime.sendMessage at
     * this extension, for the optional Connect to Varys hand-off. In a production build
     * it must name the one Varys app origin and nothing else: no ids, so no other
     * extension can connect, and no development origin, which would let anything served
     * from a developer's machine hand the extension a key.
     *
     * The worker's own list is checked too, since the two are meant to be one list and a
     * build that let a page through Chrome only to refuse it in the worker (or the other
     * way round) would be a bug no test of either half would show.
     */
    const manifest = readJson(path.join(DIST, 'manifest.json'));
    expect(manifest.externally_connectable).toEqual({ matches: ['https://varys-wine.vercel.app/*'] });
    expect(JSON.stringify(manifest)).not.toMatch(/localhost/);

    const assets = path.join(DIST, 'assets');
    for (const file of fs.readdirSync(assets).filter(f => f.endsWith('.js'))) {
      const code = fs.readFileSync(path.join(assets, file), 'utf8');
      expect(code, `${file} names a development Varys address`)
        .not.toMatch(/localhost:(3000|8000)/);
    }
  });

  test('bundles all its code, since the store rejects remotely hosted code', () => {
    /**
     * A <script src> pointing off-origin is an automatic rejection under the store's
     * remote-code policy. Everything here is bundled by Vite, and this asserts it stays
     * that way.
     */
    const html = fs.readFileSync(path.join(DIST, 'index.html'), 'utf8');
    const external = [...html.matchAll(/<script[^>]+src=["']([^"']+)["']/gi)]
      .map(m => m[1])
      .filter(src => /^(https?:)?\/\//.test(src));
    expect(external, 'the popup loads a remote script').toEqual([]);
  });
});

test.describe('the store submission document', () => {
  /**
   * The dashboard demands a written justification per permission, and a missing or vague
   * one is the most common cause of a slow review. Adding a permission is easy;
   * remembering to justify it two months later is not — so the document is held to the
   * manifest rather than trusted to stay in step with it.
   */
  const doc = () => fs.readFileSync(path.join(ROOT, 'docs', 'CHROME-WEB-STORE.md'), 'utf8');

  test('justifies every permission the manifest actually requests', () => {
    const manifest = readJson(path.join(ROOT, 'manifest.json'));
    const text = doc();
    const required = [
      ...manifest.permissions,
      ...manifest.host_permissions,
      ...manifest.optional_host_permissions,
    ];
    const undocumented = required.filter((p: string) => !text.includes(p));
    expect(undocumented, 'these are requested but not justified for review').toEqual([]);
  });

  test('does not justify permissions the manifest no longer requests', () => {
    /**
     * The other direction, which matters just as much: a justification for a permission
     * that has been dropped tells a reviewer the submission was not read before sending,
     * and invites a question about why it was ever needed.
     */
    const manifest = readJson(path.join(ROOT, 'manifest.json'));
    const text = doc();
    const granted = new Set<string>([
      ...manifest.permissions,
      ...manifest.host_permissions,
      ...manifest.optional_host_permissions,
    ]);
    // Only checks permissions this project has actually used, so the test does not
    // become a list of every Chrome permission in existence.
    const retired = ['downloads', 'cookies', 'webNavigation', 'activeTab', 'alarms']
      .filter(p => !granted.has(p))
      .filter(p => text.includes('**`' + p + '`**'));
    expect(retired, 'justified but not requested').toEqual([]);
  });

  test('still says screenshots are missing, because they are', () => {
    /**
     * A submission guide that reads as complete when it is not wastes the one sitting
     * someone sets aside to do this. Screenshots have to be captured from a real admin
     * page, so they cannot be produced here — the doc must keep saying so until they
     * exist.
     */
    expect(doc()).toMatch(/NOT YET MADE/);
  });

  test('links the privacy policy, which the store requires', () => {
    // Mandatory because the submission declares that the extension reads website
    // content. A listing cannot be submitted without a reachable policy URL.
    const text = doc();
    expect(fs.existsSync(path.join(ROOT, 'docs', 'PRIVACY.md'))).toBe(true);
    expect(text).toMatch(/PRIVACY\.md/);
  });
});

test.describe('the privacy policy', () => {
  /**
   * A privacy policy is a factual claim about what the code does, and it is the one
   * document where being out of date is a misrepresentation rather than an
   * inconvenience. So it is checked against the source rather than trusted.
   */
  const policy = () => fs.readFileSync(path.join(ROOT, 'docs', 'PRIVACY.md'), 'utf8');

  /** Every remote host the shipped source contacts, read out of the code. */
  function hostsInSource(): string[] {
    const found = new Set<string>();
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) { walk(full); continue; }
        if (!/\.(ts|tsx)$/.test(entry.name)) continue;
        const text = fs.readFileSync(full, 'utf8');
        // Require a dot and a TLD, so template literals like `https://${origin}` and
        // prose like "https://news" are not mistaken for hosts.
        for (const m of text.matchAll(/https?:\/\/([a-z0-9][a-z0-9.-]*\.[a-z]{2,})/gi)) {
          found.add(m[1].toLowerCase());
        }
      }
    };
    walk(path.join(ROOT, 'src'));
    return [...found];
  }

  test('names every remote host the extension actually contacts', () => {
    /**
     * The failure this prevents: someone adds a fetch to a new service, and the policy
     * still says the only outbound request is the update check. That is the kind of
     * inaccuracy that gets an extension removed from the store.
     */
    const text = policy();
    const undisclosed = hostsInSource().filter(h => !text.includes(h));
    expect(undisclosed, 'contacted by the code but absent from the privacy policy')
      .toEqual([]);
  });

  test('does not claim local-only storage while the code uses synced storage', () => {
    /**
     * The policy states that nothing is copied to the user's Google account, which is
     * true only while storage stays on chrome.storage.local. A single switch to
     * storage.sync would make that sentence false.
     *
     * The first version of this test gated the check on whether the policy mentioned
     * "storage.sync" — and the policy mentions it in the very sentence that promises not
     * to use it, so the guard skipped itself and passed with storage.sync live in the
     * source. It was caught by reverting, which is the only reason it is not still
     * sitting here looking like coverage. The check is now unconditional.
     */
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) { walk(full); continue; }
        if (!/\.(ts|tsx)$/.test(e.name)) continue;
        if (/chrome\.storage\.sync/.test(fs.readFileSync(full, 'utf8'))) files.push(full);
      }
    };
    walk(path.join(ROOT, 'src'));

    // Confirms the claim being guarded is actually in the policy, so this cannot pass
    // because the sentence was quietly deleted.
    expect(policy()).toMatch(/does not use `chrome\.storage\.sync`/);
    expect(files, 'uses chrome.storage.sync, but the privacy policy promises local-only')
      .toEqual([]);
  });

  test('says the Varys connection is optional and off until someone connects', () => {
    /**
     * The extension can send a person's edits to Varys, but only after they connect it.
     * The policy has to say both halves, since "collects nothing" is no longer the whole
     * story, and "off until you connect" is what keeps it honest.
     */
    const text = policy();
    expect(text).toMatch(/## If you connect it to Varys/);
    expect(text).toMatch(/off until you connect/i);
  });

  test('does not say Varys shares data with no one, when people signed in to it can see it', () => {
    /**
     * Varys shows who saved what to everyone signed in to it with access to the site (its
     * What's Working page), so "shared with no one else" and "shares nothing with any third
     * party" contradicted the policy's own retention section. What it may say: stored by
     * Varys and its hosts, shown to people signed in to Varys, given to no one outside it.
     * The store listing and What's New make the same claims, so they are held to it too.
     */
    const docs = ['PRIVACY.md', 'CHROME-WEB-STORE.md', 'WHATS-NEW.md']
      .map(name => fs.readFileSync(path.join(ROOT, 'docs', name), 'utf8')).join('\n');
    expect(docs).not.toMatch(/shar(e|es|ed)( it)? with no one else|shares nothing with any third party/i);
    expect(docs).not.toMatch(/out of (Varys's|its) record/i);
    const text = policy();
    expect(text).toMatch(/shown to people signed in to Varys/);
    expect(text).toMatch(/given to no one outside Varys/);
  });

  test('discloses that drafts hold the content being edited', () => {
    /**
     * The most sensitive thing the extension stores. It is easy to describe a draft as
     * a harmless convenience and omit that it contains unpublished text.
     */
    const text = policy();
    expect(text).toMatch(/draft/i);
    expect(text).toMatch(/unpublished/i);
  });
});

test.describe('the install instructions', () => {
  /**
   * Documentation, asserted, because the wrong-zip download was a documentation failure
   * before it was anything else: the README's only install path was `npm install && npm
   * run build`, and it never mentioned the Releases page. A non-developer following it
   * had no route that worked.
   */
  test('README sends people to the release asset before the build path', () => {
    const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
    const releases = readme.indexOf('/releases/latest');
    const build = readme.indexOf('npm run build');
    expect(releases, 'README never links the Releases page').toBeGreaterThan(-1);
    expect(build, 'README lost the build instructions').toBeGreaterThan(-1);
    expect(releases, 'the build path comes first, so non-developers hit it first')
      .toBeLessThan(build);
  });

  test('README warns off the green Code button by name', () => {
    // The specific wrong action someone took. Naming it is the whole point.
    const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
    expect(readme).toMatch(/Download ZIP/i);
  });

  test('a standalone install guide exists and does not assume a terminal', () => {
    const guide = path.join(ROOT, 'docs', 'INSTALL.md');
    expect(fs.existsSync(guide), 'docs/INSTALL.md is missing').toBe(true);
    const text = fs.readFileSync(guide, 'utf8');
    expect(text).toMatch(/releases\/latest/);
    expect(text).toMatch(/Load unpacked/i);
    // The guide is for someone who has never used GitHub. If it tells them to run npm,
    // it is the developer path wearing a different hat.
    expect(text).not.toMatch(/npm /);
  });
});
