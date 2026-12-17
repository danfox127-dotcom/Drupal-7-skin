import { test as base, expect, chromium, type BrowserContext, type Page } from '@playwright/test';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { TRUSTED_DB, TRUSTED_DB_VERSION, TRUSTED_STORE } from '../src/lib/varys/trustedStore';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Reads, writes or deletes one record in the extension's trusted store (where the Varys key
 * lives, src/lib/varys/trustedStore.ts), from an extension page: that page shares the
 * worker's origin, so it opens the same database. The object store is created the way the
 * extension creates it, in case this runs before the worker has opened the database.
 */
async function trustedStoreOp(
  context: BrowserContext, extensionId: string, op: 'get' | 'put' | 'delete', key: string, value?: unknown,
): Promise<unknown> {
  const page = await context.newPage();
  try {
    await page.goto(`chrome-extension://${extensionId}/index.html`);
    return await page.evaluate(([db, version, storeName, operation, k, v]) => new Promise((resolve, reject) => {
      const open = indexedDB.open(db as string, version as number);
      open.onupgradeneeded = () => {
        if (!open.result.objectStoreNames.contains(storeName as string)) open.result.createObjectStore(storeName as string);
      };
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const tx = open.result.transaction(storeName as string, operation === 'get' ? 'readonly' : 'readwrite');
        const store = tx.objectStore(storeName as string);
        const request = operation === 'get' ? store.get(k as string)
          : operation === 'put' ? store.put(v, k as string) : store.delete(k as string);
        tx.oncomplete = () => { open.result.close(); resolve(operation === 'get' ? request.result ?? null : null); };
        tx.onerror = () => reject(tx.error);
      };
    }), [TRUSTED_DB, TRUSTED_DB_VERSION, TRUSTED_STORE, op, key, value] as const);
  } finally {
    await page.close();
  }
}

/** The stored Varys connection as the worker keeps it, or null when there is none. */
const trustedConnection = (context: BrowserContext, extensionId: string) =>
  trustedStoreOp(context, extensionId, 'get', 'varysConnection');

/**
 * End-to-end tests against the built extension.
 *
 * Fixtures are served at real, Drupal-shaped URLs on a host the manifest matches,
 * rather than loaded over file://. That matters for two reasons:
 *
 *  1. The content script gates features on the URL — `/node/…/edit`,
 *     `/admin/structure/menu/manage/main-menu`, `/admin/content`. A file:// path like
 *     `fixtures/node-edit.html` contains none of those, so nothing ever injected and
 *     all three original tests failed. Renaming the file would not have helped; the
 *     PATH is what is inspected.
 *  2. It exercises the real `host_permissions` match patterns, which a file:// URL
 *     bypasses entirely.
 *
 * Requires a built dist/ — run `npm run build` first.
 */

const DIST = path.join(__dirname, '../dist');
const FIXTURES = path.join(__dirname, 'fixtures');

/** Fixture served for each Drupal path, longest match first. */
const ROUTES: [RegExp, string][] = [
  // Longest match first: /add before the overview it belongs to, and the collapsed
  // variant before the plain one.
  [/\/admin\/structure\/menu\/manage\/[^/]+\/add/, 'menu-add-link.html'],
  [/\/admin\/structure\/menu\/manage\/main-menu-collapsed/, 'menu-manage-collapsed.html'],
  [/\/admin\/structure\/menu\/manage\/main-menu/, 'menu-manage.html'],
  [/\/media\/browser/, 'media-browser.html'],
  [/\/admin\/content/, 'admin/content.html'],
  // The rich-editor form again, on an admin path where no Varys panel runs (see WORKER_TAB).
  [/\/admin\/d7-test\/news-ckeditor/, 'node-add-news-ckeditor.html'],
  [/\/node\/add\/news-ckeditor/, 'node-add-news-ckeditor.html'],
  [/\/node\/add\/news-varys/, 'node-add-news-varys.html'],
  [/\/node\/add\/news-media/, 'node-add-news-media.html'],
  [/\/node\/add\/news/, 'node-add-news-live.html'],
  [/\/node\/add\/page-bigmenu/, 'node-add-page-bigmenu.html'],
  [/\/node\/add\/page/, 'node-add-page.html'],
  [/\/node\/18948\/edit/, 'node-edit-media-populated.html'],
  [/\/node\/23110\/edit/, 'captured/list-populated.html'],
  [/\/node\/17176\/edit/, 'node-edit-specialty.html'],
  // Same form, CKEditor attaching on a delay — see the fixture's own comment.
  [/\/node\/17177\/edit/, 'node-edit-specialty-async.html'],
  // A published News page with Related Profiles: for the doctors a page names but does not list.
  [/\/node\/9001\/edit/, 'node-edit-news-varys.html'],
  [/\/node\/\d+\/edit/, 'node-edit.html'],
];

const read = (name: string) => fs.readFileSync(path.join(FIXTURES, name), 'utf8');

/** A host the shipped manifest matches. */
const HOST = 'https://www.cuimc.columbia.edu';

/**
 * A columbia.edu subdomain the manifest never names.
 *
 * The `https://*.columbia.edu/...` wildcard exists so a new Columbia D7 site works with no
 * manifest edit, rebuild, or reload. This host proves that, and would fail against the
 * previous per-site pattern list.
 */
const UNNAMED_HOST = 'https://someothersite.columbia.edu';

/**
 * columbia-lyme.org: a Columbia Drupal 7 site on its own domain, being migrated to vagelos
 * and columbiadoctors. Its own TLD, so neither Columbia wildcard covers it.
 */
const LYME_HOST = 'https://www.columbia-lyme.org';

export const test = base.extend<{
  context: BrowserContext;
  extensionId: string;
  /** Reads or writes the extension's settings via its own storage. */
  settings: (values: Record<string, unknown>) => Promise<void>;
}>({
  context: async ({}, use) => {
    if (!fs.existsSync(path.join(DIST, 'manifest.json'))) {
      throw new Error('dist/ is missing or unbuilt — run `npm run build` before the extension tests.');
    }

    /**
     * Headless by default.
     *
     * This used to say "Extensions only work in headful mode", which was true of Chrome's
     * OLD headless but not of --headless=new (Chrome 112+), which loads unpacked
     * extensions normally. It matters because the context fixture is per-test: headful, a
     * fifty-test file opens fifty windows one after another and steals focus each time,
     * which is unusable while anyone is working on the machine.
     *
     * Set D7_HEADFUL=1 to watch a run.
     */
    const context = await chromium.launchPersistentContext('', {
      headless: !process.env.D7_HEADFUL,
      /**
       * Full Chromium, not the headless shell.
       *
       * Playwright's default headless browser is `chrome-headless-shell`, a stripped
       * binary with NO extension support: it launches, serves pages, and silently ignores
       * `--load-extension`, so every test fails on a missing overlay with nothing in the
       * output to say why. `channel: 'chromium'` selects the full build, whose
       * --headless=new does load unpacked extensions.
       *
       * Skipped when CHROME_PATH is set, since channel and executablePath conflict.
       */
      ...(process.env.CHROME_PATH ? {} : { channel: 'chromium' as const }),
      // Falls back to Playwright's managed browser when unset. See playwright.config.ts.
      executablePath: process.env.CHROME_PATH || undefined,
      args: [
        `--disable-extensions-except=${DIST}`,
        `--load-extension=${DIST}`,
      ],
      ignoreHTTPSErrors: true,
    });

    /**
     * The update check's own network request, served locally.
     *
     * The service worker fetches latest.json from raw.githubusercontent.com on install.
     * That is a live internet request inside the test suite, and it is the one thing here
     * that can fail for reasons that have nothing to do with the extension — after six
     * suite runs in a day it started timing out, failing "the popup survives never having
     * checked" with a 30-second timeout. Confirmed pre-existing by stashing the change
     * under test and reproducing it.
     *
     * Answered with a version OLDER than anything this project will ship, so the worker
     * reaches the same verdict every time — not available — quickly and without leaving
     * the machine. The seeding helper below waits for that verdict to be written, so a
     * slow answer here stalls the whole describe block.
     *
     * Deliberately not `route.abort()`: a failed fetch reaches the same verdict, but
     * through the catch branch, and a valid answer exercises parseLatest on the way.
     */
    await context.route('**raw.githubusercontent.com/**', route => {
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          version: '0.0.1',
          notes: 'Stub answer from the test harness, deliberately ancient.',
        }),
      });
    });

    /**
     * Varys, refused unless a test stands in for it.
     *
     * Once connected, the worker posts saves to the Varys API, and a test that connects without
     * stubbing it would otherwise send a request to the real service. A test that talks to
     * Varys registers its own route, which Playwright consults before this one.
     */
    await context.route('**varys.fly.dev/**', route => route.abort('blockedbyclient'));

    const serveFixture = (route: import('@playwright/test').Route) => {
      const url = route.request().url();
      const match = ROUTES.find(([pattern]) => pattern.test(url));
      if (!match) {
        route.fulfill({ status: 404, contentType: 'text/html', body: '<html><body>not a fixture</body></html>' });
        return;
      }
      route.fulfill({ status: 200, contentType: 'text/html', body: read(match[1]) });
    };
    await context.route(`**columbia.edu/**`, serveFixture);
    // Also serves notcolumbia-lyme.org, so the lookalike test is refused by the manifest, not by DNS.
    await context.route(`**columbia-lyme.org/**`, serveFixture);

    await use(context);
    await context.close();
  },

  extensionId: async ({ context }, use) => {
    // The service worker landed with the import flow; before that there was no
    // background context and this fixture would have hung.
    let [worker] = context.serviceWorkers();
    if (!worker) worker = await context.waitForEvent('serviceworker');
    await use(worker.url().split('/')[2]);
  },

  /**
   * Seeds what the extension keeps. `varysConnection` and `varysQueue` go to the trusted store,
   * where the worker reads them (null deletes one); everything else to chrome.storage.local.
   */
  settings: async ({ context, extensionId }, use) => {
    await use(async (values: Record<string, unknown>) => {
      const { varysConnection, varysQueue, ...rest } = values;
      for (const [key, value] of [['varysConnection', varysConnection], ['varysQueue', varysQueue]] as const) {
        if (!(key in values)) continue;
        await (value === null || value === undefined
          ? trustedStoreOp(context, extensionId, 'delete', key)
          : trustedStoreOp(context, extensionId, 'put', key, value));
      }
      if (Object.keys(rest).length === 0) return;
      const page = await context.newPage();
      await page.goto(`chrome-extension://${extensionId}/index.html`);
      await page.evaluate(
        v => new Promise<void>(resolve => chrome.storage.local.set(v, () => resolve())),
        rest
      );
      await page.close();
    });
  },
});

/**
 * How long to wait for the overlay to appear.
 *
 * Was 15s, and it flaked five times in one day — always under load, always passing in
 * isolation. The overlay mounts in well under a second when the machine is idle, so a
 * higher ceiling costs nothing while things are healthy and only matters when something
 * else is competing for CPU. A genuine mount failure still fails; it just takes longer
 * to say so, which is the right trade against a false alarm that sends someone hunting a
 * regression that is not there.
 */
const OVERLAY_MOUNT_TIMEOUT = 30000;

/**
 * CKEditor is slower than the overlay and slower still under load: it fetches its config
 * and plugins before firing instanceReady, so this is several network hops even locally.
 */
const RICH_EDITOR_TIMEOUT = 30000;

/**
 * The service worker's update check does a real fetch to raw.githubusercontent.com, so
 * this one waits on the network rather than on local work.
 */
const UPDATE_CHECK_TIMEOUT = 30000;

/** The shadow-root host every injected component lives in. */
const UI = '.d7-proxy-ui-container';

/**
 * A stand-in for Drupal 7's misc/autocomplete.js, faithful where it matters: the popup is
 * inserted just before its input and placed with `position: absolute` at jQuery's
 * `$input.position()` — offsets measured against the input's offsetParent — plus the
 * input's height. Picked on mousedown, dropped on blur.
 *
 * The positioning is the point. jQuery measures against <body>, but the browser places
 * the popup inside the nearest POSITIONED ancestor in the flat tree; once the rail became
 * sticky that was the rail, the offset counted twice, and the suggestions rendered off
 * the right edge of the screen — "can't select an existing profile".
 */
const DRUPAL_AUTOCOMPLETE = `<script>
  function d7Position(el) {
    var op = el.offsetParent || document.body;
    while (op && !/^(?:body|html)$/i.test(op.nodeName) && getComputedStyle(op).position === 'static') op = op.offsetParent;
    var r = el.getBoundingClientRect();
    var root = /^(?:body|html)$/i.test(op.nodeName);
    var pr = root ? { top: -window.scrollY, left: -window.scrollX } : op.getBoundingClientRect();
    return { top: r.top - pr.top, left: r.left - pr.left };
  }
  document.addEventListener('keyup', function (e) {
    var input = e.target.closest && e.target.closest('input.form-autocomplete');
    if (!input) return;
    document.querySelectorAll('#autocomplete').forEach(function (p) { p.remove(); });
    var pos = d7Position(input);
    var popup = document.createElement('div');
    popup.id = 'autocomplete';
    popup.style.cssText = 'position:absolute;z-index:100;overflow:hidden;background:#fff;border:1px solid #888;display:none;'
      + 'top:' + (pos.top + input.offsetHeight) + 'px;left:' + pos.left + 'px;width:' + input.clientWidth + 'px';
    input.parentNode.insertBefore(popup, input);
    setTimeout(function () {
      popup.innerHTML = '<ul style="margin:0;padding:0;list-style:none"><li style="padding:4px">John Smithers</li></ul>';
      popup.style.display = 'block';
      popup.querySelector('li').addEventListener('mousedown', function () {
        input.value = 'John Smithers (202)';
        popup.remove();
      });
    }, 30);
  });
  document.addEventListener('blur', function (e) {
    if (e.target.matches && e.target.matches('input.form-autocomplete')) {
      setTimeout(function () { document.querySelectorAll('#autocomplete').forEach(function (p) { p.remove(); }); }, 100);
    }
  }, true);
</script>`;

/** Where the suggestion popup rendered, relative to the input it belongs to. */
const popupPlacement = (page: Page, inputName: string) => page.evaluate(name => {
  const input = document.querySelector(`input[name="${name}"]`) as HTMLElement;
  const li = document.querySelector('#autocomplete li') as HTMLElement | null;
  if (!li) return { shown: false, underInput: false, clickable: false };
  const i = input.getBoundingClientRect(), r = li.getBoundingClientRect();
  const hit = document.elementFromPoint(r.left + 10, r.top + r.height / 2);
  return {
    shown: r.width > 0 && r.height > 0,
    underInput: Math.abs(r.top - i.bottom) < 6 && Math.abs(r.left - i.left) < 6,
    clickable: Boolean(hit && li.contains(hit)),
  };
}, inputName);

/**
 * Opens a rail section by panel id, wherever it now lives.
 *
 * The rail lists Search & Social, Topics, Related and Menu Placement as panels; Display
 * template, Revision and Other are groups inside one "More settings" panel, and URL, SEO &
 * Sitemap folds into Search & Social behind "Override". A test that clicks straight
 * through to a section must not care which of those it is, or moving a section breaks a
 * dozen unrelated tests.
 *
 * Keyed on data attributes, NOT on header text: headers now carry a live summary on the
 * right ("Top level", "3 selected"), so a text match can hit the wrong row.
 *
 * Menu Placement's parent picker sits behind "Change"; it is opened too, since every
 * caller that opens the menu panel is there for the picker.
 */
const openRailSection = async (page: Page, panel: string) => {
  const toggle = (key: string) => page.locator(`${UI} aside [data-rail-toggle="${key}"]`);
  const open = async (key: string) => {
    if (await toggle(key).getAttribute('aria-expanded') === 'false') await toggle(key).click();
  };

  if (panel === 'seo') {
    await open('search');
    const override = page.locator(`${UI} aside [data-seo-override]`);
    if (await override.getAttribute('aria-expanded') === 'false') await override.click();
    return;
  }

  if (await toggle(panel).count() === 0) {
    await open('__more');
    await expect(page.locator(`${UI} aside [data-rail-group="${panel}"]`)).toHaveCount(1);
    return;
  }

  await open(panel);
  if (panel === 'menu') {
    const change = page.locator(`${UI} aside [data-parent-picker-toggle]`);
    if (await change.count() && await change.getAttribute('aria-expanded') === 'false') await change.click();
  }
};

/**
 * Expands everything collapsed in the overlay, nested disclosures included.
 *
 * Rail panels open one at a time when clicked, so clicking every shut header would leave
 * only the last one open. They are opened together through the editor's own event; only
 * the disclosures inside them are clicked, looping because opening one can render more.
 */
const expandAll = async (page: Page) => {
  await page.evaluate(async () => {
    document.dispatchEvent(new CustomEvent('d7-studio:expand-rail'));
    await new Promise(r => setTimeout(r, 150));
    const sr = (document.querySelector('.d7-proxy-ui-form-host') as HTMLElement).shadowRoot!;
    for (let pass = 0; pass < 4; pass++) {
      const shut = Array.from(sr.querySelectorAll<HTMLElement>('[aria-expanded="false"]:not([data-rail-toggle])'));
      if (shut.length === 0) break;
      shut.forEach(b => b.click());
      await new Promise(r => setTimeout(r, 150));
    }
    await new Promise(r => setTimeout(r, 250));
  });
};

test.describe('D7 Studio: injected on node edit forms', () => {
  test('Feature 1: Taxonomy Combobox is injected and syncs to the native select', async ({ page }) => {
    await page.goto(`${HOST}/node/123/edit`);

    const nativeSelect = page.locator('select[name="menu[parent]"]');
    await expect(page.locator(`${UI} >> text=Menu Parent Selector`)).toBeVisible();
    await expect(nativeSelect).toBeHidden();

    // Scoped by role, not position. `${UI} button` matches across EVERY injected
    // container, and HtmlExport is injected earlier in the DOM — so `.first()` hit
    // "Export Raw HTML" instead.
    //
    // The trigger also shows the CURRENT value, not a placeholder: the fixture has
    // <Main menu> pre-selected, which is the normal case on a real form. The
    // "Search for a parent..." placeholder only appears when nothing is selected,
    // which is what the original test wrongly clicked.
    const trigger = page.locator(`${UI} button[aria-haspopup="listbox"]`);
    await expect(trigger).toContainText('<Main menu>');
    await trigger.click();
    await page.click(`${UI} >> text=Our Doctors`);

    // The whole point: the modern control writes through to the real form field.
    await expect(nativeSelect).toHaveValue('main-menu:456');
    // And the trigger reflects the new selection.
    await expect(trigger).toContainText('Our Doctors');
  });

  test('the combobox strips Drupal\'s hyphen depth prefixes from labels', async ({ page }) => {
    await page.goto(`${HOST}/node/123/edit`);
    await page.locator(`${UI} button[aria-haspopup="listbox"]`).click();
    // Rendered as "About Us", not "-- About Us".
    await expect(page.locator(`${UI} >> text=About Us`).first()).toBeVisible();
    await expect(page.locator(`${UI}`).getByText('-- About Us')).toHaveCount(0);
  });

  test('Feature 2: HTML Export button is injected', async ({ page }) => {
    await page.goto(`${HOST}/node/123/edit`);
    await expect(page.locator(`${UI} >> text=Content Extraction Engine`)).toBeVisible();
    await expect(page.locator(`${UI} >> text=Export Raw HTML`)).toBeVisible();
  });
});

test.describe('D7 Studio: menu manager', () => {
  test('Feature 3: Menu Tree replaces the legacy table', async ({ page }) => {
    await page.goto(`${HOST}/admin/structure/menu/manage/main-menu`);

    await expect(page.locator(`${UI} >> text=Main Menu`).first()).toBeVisible();
    await expect(page.locator('table#menu-overview')).toBeHidden();
    await expect(page.locator(`${UI} >> text=About Us`).first()).toBeVisible();
  });

  test('parses the full hierarchy, including the disabled item', async ({ page }) => {
    await page.goto(`${HOST}/admin/structure/menu/manage/main-menu`);
    await expect(page.locator(`${UI} [data-menu-row]`)).toHaveCount(13);
    // Annual Report is unchecked in the fixture.
    await expect(page.locator(`${UI} >> text=Disabled`)).toHaveCount(1);
  });

  test('filtering keeps ancestors so hierarchy is never lost', async ({ page }) => {
    await page.goto(`${HOST}/admin/structure/menu/manage/main-menu`);
    await page.fill(`${UI} input[placeholder="Filter menu items"]`, 'billing');

    // The match plus its parent, not the match alone.
    await expect(page.locator(`${UI} [data-menu-row]`)).toHaveCount(2);
    await expect(page.locator(`${UI} >> text=Insurance & Billing`)).toBeVisible();
    await expect(page.locator(`${UI} >> text=Patient Resources`)).toBeVisible();
  });

  test('editing marks the menu dirty and Revert restores it', async ({ page }) => {
    await page.goto(`${HOST}/admin/structure/menu/manage/main-menu`);
    await expect(page.locator(`${UI} >> text=No changes`)).toBeVisible();

    await page.locator(`${UI} button[aria-label="Indent"]`).nth(1).click();
    await expect(page.locator(`${UI} >> text=1 change`)).toBeVisible();

    await page.locator(`${UI} button`, { hasText: 'Revert' }).click();
    await expect(page.locator(`${UI} >> text=No changes`)).toBeVisible();
  });
});

test.describe('D7 Studio: content list', () => {
  test('replaces Drupal\'s table and filters as you type', async ({ page }) => {
    await page.goto(`${HOST}/admin/content`);

    await expect(page.locator(`${UI} >> text=9 of 9 items`)).toBeVisible();
    await expect(page.locator('#node-admin-content table')).toBeHidden();

    await page.fill(`${UI} input[type=text]`, 'atrial');
    // No Apply button; the list narrows on keystroke.
    await expect(page.locator(`${UI} li[data-row-index]`)).toHaveCount(1);
  });

  test('maps Drupal status text onto the design\'s labels', async ({ page }) => {
    await page.goto(`${HOST}/admin/content`);
    // "not published" becomes Draft; "needs review" is a moderation state.
    await expect(page.locator(`${UI} >> text=Published`).first()).toBeVisible();
    await expect(page.locator(`${UI} >> text=Draft`).first()).toBeVisible();
    await expect(page.locator(`${UI} >> text=Needs review`).first()).toBeVisible();
  });

  test('J/K moves the keyboard cursor', async ({ page }) => {
    await page.goto(`${HOST}/admin/content`);
    await expect(page.locator(`${UI} li[data-row-index]`).first()).toBeVisible();

    await page.keyboard.press('j');
    // aria-current marks the cursor; class names carry hover: variants and are not a
    // reliable signal.
    await expect(page.locator(`${UI} li[aria-current="true"]`)).toHaveAttribute('data-row-index', '1');

    await page.keyboard.press('k');
    await expect(page.locator(`${UI} li[aria-current="true"]`)).toHaveAttribute('data-row-index', '0');
  });
});

test.describe('D7 Studio: command palette', () => {
  const OVERLAY = '.d7-proxy-ui-overlay';

  test('opens on the keyboard chord and closes on Escape', async ({ page }) => {
    await page.goto(`${HOST}/admin/content`);
    await expect(page.locator(`${UI}`).first()).toBeVisible();

    await expect(page.locator(`${OVERLAY} [role="dialog"]`)).toHaveCount(0);
    await page.keyboard.press('ControlOrMeta+k');
    await expect(page.locator(`${OVERLAY} [role="dialog"]`)).toBeVisible();

    await page.keyboard.press('Escape');
    // Unmounted, not merely hidden — a fixed overlay left on someone else's page
    // breaks their layout.
    await expect(page.locator(OVERLAY)).toHaveCount(0);
  });

  test('hides node-only commands away from a node page', async ({ page }) => {
    await page.goto(`${HOST}/admin/content`);
    await expect(page.locator(`${UI}`).first()).toBeVisible();
    await page.keyboard.press('ControlOrMeta+k');

    await expect(page.locator(`${OVERLAY} [role="option"]`).first()).toBeVisible();
    await expect(page.locator(`${OVERLAY} >> text=Copy public HTML of this node`)).toHaveCount(0);
    await expect(page.locator(`${OVERLAY} >> text=Main menu manager`)).toBeVisible();
  });

  test('offers Copy public HTML on a node page', async ({ page }) => {
    await page.goto(`${HOST}/node/123/edit`);
    await expect(page.locator(`${UI}`).first()).toBeVisible();
    await page.keyboard.press('ControlOrMeta+k');
    // Exact: the span-free variant's label starts with the same words.
    await expect(page.locator(OVERLAY).getByText('Copy public HTML of this node', { exact: true })).toBeVisible();
    await expect(page.locator(OVERLAY).getByText('Copy public HTML of this node, without span tags', { exact: true }))
      .toBeVisible();
  });
});

test.describe('D7 Studio: copying a page between sites', () => {
  const OVERLAY = '.d7-proxy-ui-overlay';
  const TITLE = 'Why Are Girls Starting Puberty Earlier?';

  /**
   * Opens the palette, waiting for the content script rather than for an injection.
   *
   * The other palette tests wait for `.d7-proxy-ui-container` first, which works where
   * they run because the content list or the menu-parent combobox has mounted something.
   * node-edit-media-populated.html has neither a `menu[parent]` select nor a
   * `#page-title`, so nothing injects there and that wait can only time out — which is
   * how three of these tests failed on their first run, all with "element(s) not found"
   * rather than anything to do with copying.
   *
   * The palette needs no injection: it is a keydown listener registered at startup. So
   * the readiness signal is the palette itself opening. It presses ONLY when the dialog
   * is absent, because ⌘K toggles — a blind retry would close the dialog the previous
   * press had just opened.
   */
  async function openPalette(page: import('@playwright/test').Page) {
    const dialog = page.locator(`${OVERLAY} [role="dialog"]`);
    await expect(async () => {
      if (await dialog.count() === 0) await page.keyboard.press('ControlOrMeta+k');
      await expect(dialog).toBeVisible({ timeout: 500 });
    }).toPass({ timeout: 20000 });
  }

  const choose = (page: import('@playwright/test').Page, label: string) =>
    page.locator(`${OVERLAY} >> text=${label}`).click();

  /**
   * The confirmation toast, by its ARIA role rather than by a container.
   *
   * It is rendered by the palette, which mounts through injectOverlay into
   * `.d7-proxy-ui-overlay` — NOT `.d7-proxy-ui-container`, which is what
   * injectComponent uses for the in-page widgets. Asserting against the container
   * could never match, and because the toast unmounts the whole palette after six
   * seconds the failure arrived as an empty page snapshot rather than as a wrong
   * selector. role=status is what the toast is, wherever it gets mounted.
   */
  const toast = (page: import('@playwright/test').Page) => page.locator('[role="status"]');

  /**
   * The whole loop through the real extension: copy on one host, paste on another.
   *
   * Two different hosts deliberately. The copy travels through chrome.storage.local,
   * which is shared across every site the extension runs on — doing this on one host
   * would pass even if the copy were stored per-origin.
   *
   * It also exercises the label tier end to end, which is the case that matters most in
   * a real migration. The source form names its title `title_field[und][0][value]` and
   * the destination names it plain `title`, so no machine name matches and the paste has
   * to recognise them by the label Drupal renders against each.
   */
  test('a page copied on one site fills a form on another', async ({ page }) => {
    await page.goto(`${HOST}/node/18948/edit`);
    await openPalette(page);
    await choose(page, 'Copy this page for pasting');
    await expect(toast(page)).toContainText('Page copied');

    // A different Columbia host, matched only by the manifest's wildcard.
    await page.goto(`${UNNAMED_HOST}/node/add/page`);
    await openPalette(page);
    await choose(page, 'Paste the copied page');

    // The review opens, and the form is still untouched — the promise the whole
    // product rests on.
    await expect(page.locator(`${OVERLAY} >> text=Paste a page`).first()).toBeVisible();
    /**
     * The sticky bar names the page being pasted. Asserted there rather than on the
     * Title row's box, because React drives that textarea by `value` and a text engine
     * reads element text content, which a controlled textarea does not have.
     */
    await expect(page.locator(`${OVERLAY} >> text=${TITLE}`).first()).toBeVisible();

    /**
     * Pins WHICH tier matched, rather than just that something did.
     *
     * Revert-checking caught this: with the exact-label tier deleted the test still
     * passed, because normalizeLabel('Title') also equals normalizeLabel('Title') and
     * the weakest tier quietly picked it up. So the test proved "matched somehow", while
     * its comment claimed it proved the label tier.
     *
     * The source here carries one matchable field, so the badge is unambiguous:
     * "Matched by name" is the exact-label tier and "Best guess" is the normalized one.
     * Deleting either tier now changes the badge and fails this.
     */
    await expect(page.locator(`${OVERLAY} >> text=Matched by name`).first()).toBeVisible();
    await expect(page.locator(`${OVERLAY} >> text=Best guess`)).toHaveCount(0);

    await expect(page.locator('input[name="title"]')).toHaveValue('');

    await page.locator(`${OVERLAY} >> button:has-text("Fill this form")`).click();

    await expect(page.locator(`${OVERLAY} >> text=Pasted`).first()).toBeVisible();
    await expect(page.locator('input[name="title"]')).toHaveValue(TITLE);
  });

  test('a page copied on columbia-lyme.org pastes into a Columbia site', async ({ page }) => {
    // What the Lyme site is for: copying its pages into vagelos and columbiadoctors.
    await page.goto(`${LYME_HOST}/node/18948/edit`);
    await openPalette(page);
    await choose(page, 'Copy this page for pasting');
    await expect(toast(page)).toContainText('Page copied');

    await page.goto(`${HOST}/node/add/page`);
    await openPalette(page);
    await expect(page.locator(`${OVERLAY} >> text=Paste the copied page`)).toBeVisible();
  });

  test('Paste is not offered when nothing has been copied', async ({ page }) => {
    /**
     * Each test gets a fresh browser context, so storage starts empty here. The command
     * must be absent rather than present-and-failing: a palette entry that opens an
     * empty review is worse than no entry at all.
     */
    await page.goto(`${HOST}/node/add/page`);
    await openPalette(page);
    await expect(page.locator(`${OVERLAY} >> text=Paste the copied page`)).toHaveCount(0);
  });

  test('Copy is offered on an edit form but not on an add form', async ({ page }) => {
    // An add form has nothing to copy, so offering it would store an empty snapshot and
    // then report success.
    await page.goto(`${HOST}/node/add/page`);
    await openPalette(page);
    await expect(page.locator(`${OVERLAY} >> text=Copy this page for pasting`)).toHaveCount(0);

    await page.goto(`${HOST}/node/18948/edit`);
    await openPalette(page);
    await expect(page.locator(`${OVERLAY} >> text=Copy this page for pasting`)).toBeVisible();
  });

  test('the images the source page used are listed for re-attaching', async ({ page }) => {
    /**
     * The populated fixture has a teaser and a hero image. Neither can be copied — a
     * file id belongs to one site's database — so the review has to name them, and the
     * destination's own media widget has to be left alone.
     */
    await page.goto(`${HOST}/node/18948/edit`);
    await openPalette(page);
    await choose(page, 'Copy this page for pasting');
    await expect(toast(page)).toContainText('Page copied');

    await page.goto(`${UNNAMED_HOST}/node/add/page`);
    await openPalette(page);
    await choose(page, 'Paste the copied page');

    await expect(page.locator(`${OVERLAY} >> text=Images to attach yourself`).first()).toBeVisible();
    await expect(page.locator(`${OVERLAY} >> text=puberty-study-teaser.jpg`).first()).toBeVisible();
    await expect(page.locator(`${OVERLAY} >> text=puberty-study-hero.jpg`).first()).toBeVisible();
  });
});

test.describe('D7 Studio: getting out of the paste summary', () => {
  const OVERLAY = '.d7-proxy-ui-overlay';

  async function openPalette(page: import('@playwright/test').Page) {
    const dialog = page.locator(`${OVERLAY} [role="dialog"]`);
    await expect(async () => {
      if (await dialog.count() === 0) await page.keyboard.press('ControlOrMeta+k');
      await expect(dialog).toBeVisible({ timeout: 500 });
    }).toPass({ timeout: 20000 });
  }

  /** Copies a page, then pastes it, leaving the summary banner on screen. */
  async function pasteAndLand(page: import('@playwright/test').Page) {
    await page.goto(`${HOST}/node/18948/edit`);
    await openPalette(page);
    await page.locator(`${OVERLAY} >> text=Copy this page for pasting`).click();
    await expect(page.locator('[role="status"]')).toContainText('Page copied');

    await page.goto(`${UNNAMED_HOST}/node/add/page`);
    await openPalette(page);
    await page.locator(`${OVERLAY} >> text=Paste the copied page`).click();
    await page.locator(`${OVERLAY} >> button:has-text("Fill this form")`).click();
    await expect(page.locator(`${OVERLAY} >> text=Pasted`).first()).toBeVisible();
  }

  test('the summary does not swallow clicks on the form behind it', async ({ page }) => {
    /**
     * THE bug, and asserted where it actually lived rather than via whichever Drupal
     * control happened to sit in the band.
     *
     * The summary's wrapper is `fixed left-0 right-0` — the full viewport — while the
     * panel inside it is 860px and centred. Its left and right thirds were therefore
     * invisible AND still swallowing clicks, and on a wide window Drupal's "Save draft
     * to Drupal" and "Publish" sit in exactly that band. Reported as "I click and
     * nothing happens".
     *
     * Two earlier versions of this test proved nothing, both caught before committing:
     * one read the Save button wherever it happened to be, which on this form is below
     * the fold, so elementFromPoint returned null either way; the next tried to scroll
     * Save into the band and could not, and said so rather than passing.
     *
     * So this tests the strip itself: a point inside its band but out in the empty
     * margin must reach the page, not the overlay. That is exactly what broke, it needs
     * no scrolling, and the strip is always on screen.
     */
    await page.setViewportSize({ width: 1600, height: 900 });
    await pasteAndLand(page);

    const result = await page.evaluate(() => {
      const host = document.querySelector('.d7-proxy-ui-overlay');
      const strip = host?.shadowRoot?.querySelector('.fixed') as HTMLElement | null;
      const panel = strip?.firstElementChild as HTMLElement | null;
      if (!strip || !panel) return { ok: false, why: 'the summary banner was not found' };

      const band = strip.getBoundingClientRect();
      const inner = panel.getBoundingClientRect();

      // Out in the strip's left margin, clear of the panel, vertically mid-band.
      const x = Math.max(4, inner.left / 2);
      const y = band.top + band.height / 2;
      if (x >= inner.left) return { ok: false, why: 'the panel fills the strip; no margin to test' };

      const hit = document.elementFromPoint(x, y);
      return {
        ok: true,
        stripEvents: getComputedStyle(strip).pointerEvents,
        panelEvents: getComputedStyle(panel).pointerEvents,
        // The failure signature: the overlay host is what the browser hands back.
        hitsOverlay: hit ? hit.classList.contains('d7-proxy-ui-overlay') : false,
        hit: hit ? `${hit.tagName}.${String(hit.className).slice(0, 60)}` : 'null',
      };
    });

    expect(result.ok, result.why).toBe(true);
    expect(result.stripEvents, 'the full-width strip must let clicks through').toBe('none');
    expect(result.panelEvents, 'the panel itself must still be usable').toBe('auto');
    expect(result.hitsOverlay, `the overlay is still intercepting: ${result.hit}`).toBe(false);
  });

  test('Escape closes the summary', async ({ page }) => {
    await pasteAndLand(page);
    await page.keyboard.press('Escape');
    // Unmounted, not merely hidden — a fixed overlay left on someone else's page is
    // exactly what made this feel like a trap.
    await expect(page.locator(`${OVERLAY} >> text=Pasted`)).toHaveCount(0);
  });

  test('the Dismiss button closes the summary', async ({ page }) => {
    // Three ways out, because the report was "I cannot exit the media review".
    await pasteAndLand(page);
    await page.locator(`${OVERLAY} >> button:has-text("Dismiss")`).click();
    await expect(page.locator(`${OVERLAY} >> text=Pasted`)).toHaveCount(0);
  });

  test('the filled values survive dismissing the summary', async ({ page }) => {
    // Closing the report must not undo the work it was reporting on.
    await pasteAndLand(page);
    await page.keyboard.press('Escape');
    await expect(page.locator('input[name="title"]'))
      .toHaveValue('Why Are Girls Starting Puberty Earlier?');
  });
});

test.describe('D7 Studio: the popup offers copy and paste', () => {
  test('Copy a Drupal Node is its own section, separate from the URL importer', async ({ page, extensionId }) => {
    /**
     * The two read as the same thing and are not: this one reads another site's node
     * FORM, where every field's real value is available, while the importer scrapes a
     * themed page and recovers title, summary and body. They were previously adjacent
     * with nothing to tell them apart.
     */
    await page.goto(`chrome-extension://${extensionId}/index.html`);
    // Exact, because the importer's own "use Copy a Drupal Node above" cross-reference
    // matches the same words — which is the point of it, and a strict-mode violation.
    await expect(page.getByText('Copy a Drupal Node', { exact: true })).toBeVisible();
    await expect(page.getByText('Import From a URL', { exact: true })).toBeVisible();
    await expect(page.locator('text=use Copy a Drupal Node above')).toBeVisible();
  });

  test('the buttons are disabled away from a node form, rather than failing', async ({ page, extensionId }) => {
    /**
     * The popup's own tab is an extension page, so neither action is possible here —
     * which is the state being asserted. A button that is enabled and then reports "the
     * extension is not running on this page" teaches people to distrust it.
     */
    await page.goto(`chrome-extension://${extensionId}/index.html`);
    await expect(page.locator('button:has-text("Copy this page")')).toBeDisabled();
    await expect(page.locator('button:has-text("nothing copied yet")')).toBeDisabled();
  });

  test('a copy is named on the Paste button, not just counted', async ({ page, extensionId }) => {
    // "Paste" alone does not say which of up to five copies is about to be applied.
    await page.goto(`chrome-extension://${extensionId}/index.html`);
    await page.evaluate(() => new Promise<void>(resolve => chrome.storage.local.set({
      'clone:clipboard': [{
        version: 1,
        sourceUrl: 'https://www.neurology.columbia.edu/node/1313/edit',
        sourceOrigin: 'https://www.neurology.columbia.edu',
        contentType: 'program',
        title: 'Ludwig Center for Research on Neurodegeneration',
        capturedAt: Date.now(),
        fields: [{ machineName: 'title_field[und][0][value]', baseName: 'title_field',
          label: 'Title', kind: 'text', section: 'primary', required: true,
          multiValue: false, value: 'Ludwig Center', optionLabels: null }],
        paragraphs: [], omitted: [],
        media: [{
          baseName: 'field_image_teaser', label: 'Teaser Image', fid: '5566',
          filename: 'kizil_lab_image_cuimc.jpg',
          url: 'https://www.neurology.columbia.edu/sites/default/files/kizil_lab_image_cuimc.jpg',
          thumbnailUrl: null,
        }],
      }],
    }, () => resolve())));
    await page.reload();

    await expect(page.locator('text=Ludwig Center for Research on Neurodegeneration').first())
      .toBeVisible();
    await expect(page.locator('button:has-text("Paste")')).toContainText('Ludwig Center');
  });

  test("a copied page's image URLs survive in the popup", async ({ page, extensionId }) => {
    /**
     * The review's summary can be dismissed, and should be — it covers the form. Without
     * a second home for these, dismissing it would throw away the only record of which
     * images the old page used and where to get them, and the only route back would be
     * pasting again over a form already filled in.
     */
    await page.goto(`chrome-extension://${extensionId}/index.html`);
    await page.evaluate(() => new Promise<void>(resolve => chrome.storage.local.set({
      'clone:clipboard': [{
        version: 1, sourceUrl: 'https://www.neurology.columbia.edu/node/1313/edit',
        sourceOrigin: 'https://www.neurology.columbia.edu', contentType: 'program',
        title: 'Ludwig Center', capturedAt: Date.now(), fields: [], paragraphs: [], omitted: [],
        media: [{
          baseName: 'field_image_teaser', label: 'Teaser Image', fid: '5566',
          filename: 'kizil_lab_image_cuimc.jpg',
          url: 'https://www.neurology.columbia.edu/sites/default/files/kizil_lab_image_cuimc.jpg',
          thumbnailUrl: null,
        }],
      }],
    }, () => resolve())));
    await page.reload();

    await expect(page.locator('text=kizil_lab_image_cuimc.jpg')).toBeVisible();
    const link = page.locator('a[href*="kizil_lab_image_cuimc.jpg"]');
    await expect(link).toHaveAttribute('rel', /noopener/);
  });
});

test.describe('D7 Studio: host matching', () => {
  test('a columbia.edu subdomain the manifest never names still works', async ({ page }) => {
    await page.goto(`${UNNAMED_HOST}/node/123/edit`);
    // The point of the wildcard: no manifest edit needed for a new Columbia site.
    await expect(page.locator(`${UI} >> text=Menu Parent Selector`)).toBeVisible();
  });

  test('the bare apex domain matches too, not only subdomains', async ({ page }) => {
    // Chrome's `*.` matches the domain itself as well as any depth of subdomain.
    await page.goto('https://columbia.edu/admin/content');
    await expect(page.locator(`${UI} >> text=9 of 9 items`)).toBeVisible();
  });

  test('a deep subdomain matches, since `*.` spans multiple levels', async ({ page }) => {
    await page.goto('https://www.vagelos.columbia.edu/admin/structure/menu/manage/main-menu');
    await expect(page.locator(`${UI} [data-menu-row]`)).toHaveCount(13);
  });

  test('columbia-lyme.org, a domain of its own, runs the editor', async ({ page }) => {
    await page.goto(`${LYME_HOST}/node/123/edit`);
    await expect(page.locator(`${UI} >> text=Menu Parent Selector`)).toBeVisible();
  });

  test('a lookalike of columbia-lyme.org is not matched', async ({ page }) => {
    await page.goto('https://www.notcolumbia-lyme.org/node/123/edit');
    await expect(page.locator(UI)).toHaveCount(0);
  });

  test('paths outside /admin and /node are not matched', async ({ page }) => {
    // The wildcard widens the HOST, not the paths — the site root stays untouched.
    await page.goto(`${UNNAMED_HOST}/`);
    await expect(page.locator(UI)).toHaveCount(0);
  });
});

test.describe('D7 Studio: relocated native widgets', () => {
  /**
   * Media and Paragraphs widgets are moved into the overlay rather than reimplemented.
   * The properties below are what make that safe, and each fails silently if broken —
   * a widget that looks right but is no longer submitted loses the editor's work.
   */
  const inRail = async (page: import('@playwright/test').Page) => {
    await settingsFor(page);
    await page.goto(`${HOST}/node/add/news`);
    await expect(page.locator(`${UI} input[aria-label="Title"]`)).toBeVisible();
    // Multimedia sits in the left column now, expanded, so there is nothing to click —
    // but wait for it, because its slots are what these tests inspect.
    await expect(page.locator(`${UI} [data-left-section="multimedia"]`)).toBeVisible();
  };

  let settingsFor: (page: import('@playwright/test').Page) => Promise<void>;

  test.beforeEach(async ({ settings }) => {
    settingsFor = async () => { await settings({ nodeEditor: true, combobox: false, htmlExport: false }); };
  });

  test('the overlay mounts inside the form, and the form is not display:none', async ({ page }) => {
    await inRail(page);
    // Both are prerequisites: a widget outside the form is not submitted, and a
    // descendant of a display:none ancestor cannot be revealed at all.
    const state = await page.evaluate(() => {
      const host = document.querySelector('.d7-proxy-ui-form-host')!;
      const form = document.querySelector('form.node-form') as HTMLFormElement;
      return {
        hostInForm: Boolean(host.closest('form.node-form')),
        formVisible: getComputedStyle(form).display !== 'none',
        originalContentHidden: form.querySelectorAll('[data-d7-hidden]').length > 0,
      };
    });
    expect(state).toEqual({ hostInForm: true, formVisible: true, originalContentHidden: true });
  });

  test('media widgets are relocated, visible, and still inside the form', async ({ page }) => {
    await inRail(page);
    const relocated = await page.evaluate(() => {
      const host = document.querySelector('.d7-proxy-ui-form-host')!;
      return [...host.children].filter(c => c.hasAttribute('slot')).map(c => ({
        input: (c.querySelector('input') as HTMLInputElement | null)?.name,
        visible: getComputedStyle(c as HTMLElement).display !== 'none',
        inForm: Boolean(c.closest('form.node-form')),
      }));
    });
    expect(relocated.every(r => r.visible && r.inForm)).toBe(true);
    // Autocompletes are relocated as well, so this asserts the media pair is present
    // rather than that it is the whole set.
    expect(relocated.map(r => r.input)).toEqual(expect.arrayContaining([
      'media[field_image_teaser_und_0]', 'media[field_image_hero_und_0]',
    ]));
  });

  test('relocated inputs are still submitted with the form', async ({ page }) => {
    // The property that would break saving without any visible symptom.
    await inRail(page);
    const submitted = await page.evaluate(() => {
      const fd = new FormData(document.querySelector('form.node-form') as HTMLFormElement);
      return {
        teaser: fd.has('media[field_image_teaser_und_0]'),
        hero: fd.has('media[field_image_hero_und_0]'),
        title: fd.has('title_field[und][0][value]'),
      };
    });
    expect(submitted).toEqual({ teaser: true, hero: true, title: true });
  });

  test('a value entered in the relocated widget reaches the form data', async ({ page }) => {
    await inRail(page);
    await page.fill('input[name="media[field_image_teaser_und_0]"]', '12345');
    const value = await page.evaluate(() =>
      new FormData(document.querySelector('form.node-form') as HTMLFormElement)
        .get('media[field_image_teaser_und_0]'));
    expect(value).toBe('12345');
  });

  test('the widget renders inside its column, not overflowing beside it', async ({ page }) => {
    await inRail(page);
    // Measured against the Multimedia block, which is in the writing column now. A
    // projected widget wider than its host reads as a broken layout even though the
    // slotting worked, so the bound is worth keeping wherever the section lives.
    const fits = await page.evaluate(() => {
      const host = document.querySelector('.d7-proxy-ui-form-host')!;
      const widget = [...host.children].find(c => c.getAttribute('slot')?.includes('teaser')) as HTMLElement;
      const block = host.shadowRoot!.querySelector('[data-left-section="multimedia"]')!;
      const w = widget.getBoundingClientRect(), b = block.getBoundingClientRect();
      return w.width > 0 && w.left >= b.left - 2 && w.right <= b.right + 2;
    });
    expect(fits).toBe(true);
  });

  test('autocompletes are relocated so Drupal\'s type-to-select still works', async ({ page }) => {
    /**
     * The regression this guards. Drupal binds its autocomplete to the ORIGINAL input on
     * keyup; a re-rendered text box looks identical and has no type-ahead at all. On
     * Related Content that behavior is load-bearing — the editor is matching against real
     * node titles and cannot be expected to know them exactly.
     */
    await settingsFor(page);
    await page.goto(`${HOST}/node/add/news`);
    await expect(page.locator(`${UI} input[aria-label="Title"]`)).toBeVisible();
    await openRailSection(page, 'related');

    const relocated = await page.evaluate(() => {
      const host = document.querySelector('.d7-proxy-ui-form-host')!;
      const w = [...host.children].find(c => c.getAttribute('slot')?.includes('field-services'));
      return {
        found: Boolean(w),
        // Multi-value plumbing must travel with the field: the Add button is a SIBLING of
        // the delta table, so relocating only the inner .form-item would strand it and an
        // editor could never add a second item.
        addAnother: Boolean(w?.querySelector('input[value="Add another item"]')),
        rowWeight: Boolean(w?.querySelector('select[name*="_weight"]')),
        stillInForm: Boolean(w?.closest('form.node-form')),
      };
    });
    expect(relocated).toEqual({ found: true, addAnother: true, rowWeight: true, stillInForm: true });
  });

  test('a relocated autocomplete still submits what was typed', async ({ page }) => {
    await settingsFor(page);
    await page.goto(`${HOST}/node/add/news`);
    await expect(page.locator(`${UI} input[aria-label="Title"]`)).toBeVisible();
    await openRailSection(page, 'related');

    const input = page.locator('input[name="field_services[und][0][target_id]"]');
    // Real keystrokes: fill() dispatches only input/change, so it would not exercise the
    // keyup path Drupal's autocomplete listens on.
    await input.click();
    await input.pressSequentially('cardiology', { delay: 20 });

    const value = await page.evaluate(() =>
      new FormData(document.querySelector('form.node-form') as HTMLFormElement)
        .get('field_services[und][0][target_id]'));
    expect(value).toBe('cardiology');
  });

  test('the suggestions appear under the related field, where they can be clicked', async ({ page, context }) => {
    // Reported: "not sure it's working for any related content". Every related field is a
    // relocated autocomplete in the sticky rail, so every one of them was affected.
    const url = `${HOST}/node/add/news?suggestions`;
    await context.route(url, route => route.fulfill({
      status: 200, contentType: 'text/html',
      body: read('node-add-news-live.html').replace('</body>', `${DRUPAL_AUTOCOMPLETE}</body>`),
    }));
    await settingsFor(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(url);
    await expect(page.locator(`${UI} input[aria-label="Title"]`)).toBeVisible();
    await openRailSection(page, 'related');

    const input = page.locator('input[name="field_services[und][0][target_id]"]');
    await input.click();
    await input.pressSequentially('smi', { delay: 30 });
    await expect(page.locator('#autocomplete li')).toBeVisible();

    expect(await popupPlacement(page, 'field_services[und][0][target_id]'))
      .toEqual({ shown: true, underInput: true, clickable: true });
    await page.locator('#autocomplete li').click();
    await expect(input).toHaveValue('John Smithers (202)');
  });

  test('the suggestions follow the field when the rail scrolls', async ({ page, context }) => {
    const url = `${HOST}/node/add/news?suggestions-scroll`;
    await context.route(url, route => route.fulfill({
      status: 200, contentType: 'text/html',
      body: read('node-add-news-live.html').replace('</body>', `${DRUPAL_AUTOCOMPLETE}</body>`),
    }));
    await settingsFor(page);
    // Short enough that the rail, open on Related Content, has to scroll.
    await page.setViewportSize({ width: 1440, height: 420 });
    await page.goto(url);
    await expect(page.locator(`${UI} input[aria-label="Title"]`)).toBeVisible();
    await openRailSection(page, 'related');

    const input = page.locator('input[name="field_services[und][0][target_id]"]');
    await input.click();
    await input.pressSequentially('smi', { delay: 30 });
    await expect(page.locator('#autocomplete li')).toBeVisible();

    const scrolled = await page.evaluate(() => {
      const aside = (document.querySelector('.d7-proxy-ui-form-host') as HTMLElement).shadowRoot!.querySelector('aside')!;
      const before = aside.scrollTop;
      // Clicking the input scrolled it into view, which can leave the rail at its end.
      aside.scrollTop += before >= 40 ? -40 : 40;
      return Math.abs(aside.scrollTop - before);
    });
    expect(scrolled, 'the rail must actually scroll for this to test anything').toBeGreaterThan(0);
    await page.waitForTimeout(100);
    expect((await popupPlacement(page, 'field_services[und][0][target_id]')).underInput).toBe(true);
  });

  test('a row carried inside another field\'s widget draws no empty box', async ({ page, context }) => {
    /**
     * Reported from a People List on vagelos: a column of empty bordered boxes, one per
     * person subfield, and an empty box beside the structured content.
     *
     * Every row of a relocated multi-value widget walks as its own field, and is marked
     * slotted so it is not reimplemented beside the real one. Rendered as a slot, each
     * drew the slot's bordered frame around nothing, because no carrier is named for it.
     */
    const url = `${HOST}/node/add/news?related-rows`;
    const html = read('node-add-news-live.html')
      .replace(
        /<tbody><tr>[\s\S]*?<\/tr><\/tbody>/,
        ['Jane Smith (101)', 'John Doe (102)', ''].map((value, delta) => `<tr><td><div class="form-item form-type-textfield">
          <label for="edit-field-services-${delta}">Related Services</label>
          <input type="text" id="edit-field-services-${delta}" name="field_services[und][${delta}][target_id]" value="${value}" class="form-text form-autocomplete" />
        </div></td><td><div class="form-item form-type-select">
          <label for="edit-services-weight-${delta}">Weight for row ${delta + 1}</label>
          <select id="edit-services-weight-${delta}" name="field_services[und][${delta}][_weight]"><option value="0">0</option></select>
        </div></td></tr>`).join('').replace(/^/, '<tbody>') + '</tbody>'
      );
    await context.route(url, route => route.fulfill({ status: 200, contentType: 'text/html', body: html }));

    await settingsFor(page);
    await page.goto(url);
    await expect(page.locator(`${UI} input[aria-label="Title"]`)).toBeVisible();
    await openRailSection(page, 'related');
    await expect(page.locator('input[name="field_services[und][2][target_id]"]')).toBeVisible();

    const boxes = await page.evaluate(() => {
      const sr = (document.querySelector('.d7-proxy-ui-form-host') as HTMLElement).shadowRoot!;
      return Array.from(sr.querySelectorAll('.d7-slot-host')).map(box => {
        const slot = box.querySelector('slot') as HTMLSlotElement | null;
        return { name: slot?.name ?? '', filled: (slot?.assignedElements().length ?? 0) > 0 };
      });
    });
    expect(boxes.filter(b => !b.filled)).toEqual([]);
    // And the table itself is still on screen, every row of it.
    expect(boxes.some(b => b.name.includes('field-services'))).toBe(true);
  });

  test('an empty Structured Content shows its Add button next to the type chooser', async ({ page, context }) => {
    /**
     * Reported on nursing: choosing People List did nothing. A real capture of
     * nursing.columbia.edu/node/5050/edit showed why — the editor moved only the type
     * chooser, and "Add new Content Item" stayed behind in the hidden form.
     */
    const url = `${HOST}/node/5050/edit?empty-paragraphs`;
    await context.route(url, route => route.fulfill({
      status: 200, contentType: 'text/html', body: read('clone/page-nursing-empty-paragraphs.html'),
    }));
    await settingsFor(page);
    await page.goto(url);
    await page.waitForSelector('.d7-proxy-ui-form-host', { timeout: OVERLAY_MOUNT_TIMEOUT });

    const add = page.locator('input[name="field_page_paragraphs_add_more_add_more"]');
    await expect(add).toBeVisible();
    await expect(page.locator('select[name="field_page_paragraphs_add_more_type"]')).toBeVisible();
    expect(await page.evaluate(() => {
      const button = document.querySelector('input[name="field_page_paragraphs_add_more_add_more"]')!;
      const chooser = document.querySelector('select[name="field_page_paragraphs_add_more_type"]')!;
      const carrier = chooser.closest('.d7-relocated-widget');
      return Boolean(carrier) && carrier === button.closest('.d7-relocated-widget');
    })).toBe(true);
  });

  test('a new gallery shows its Images field, with Add Image, and says it is still needed', async ({ page, context }) => {
    /**
     * Found on vagelos: Gallery's Images field offers one item type, so Drupal draws only
     * an "Add Image" button — no type chooser. The walker dropped submit buttons, so the
     * required field did not exist and a new gallery could not be finished. Real capture.
     */
    const url = `${HOST}/node/add/gallery`;
    await context.route(url, route => route.fulfill({
      status: 200, contentType: 'text/html', body: read('node-add-gallery.html'),
    }));
    await settingsFor(page);
    await page.goto(url);
    await page.waitForSelector('.d7-proxy-ui-form-host', { timeout: OVERLAY_MOUNT_TIMEOUT });

    const add = page.locator('input[name="field_generic_paragraphs_add_more_add_more_bundle_image"]');
    await expect(add).toBeVisible();
    const state = await page.evaluate(() => {
      const button = document.querySelector('input[name="field_generic_paragraphs_add_more_add_more_bundle_image"]')!;
      const sr = (document.querySelector('.d7-proxy-ui-form-host') as HTMLElement).shadowRoot!;
      return {
        relocated: Boolean(button.closest('.d7-relocated-widget')),
        stillNeeded: /Title and Images still needed/.test(sr.textContent ?? ''),
        textBoxes: Array.from(sr.querySelectorAll('input[type="text"]'))
          .filter(i => (i as HTMLInputElement).value === 'Add Image').length,
      };
    });
    expect(state).toEqual({ relocated: true, stillNeeded: true, textBoxes: 0 });
  });

  test('an empty Unit Heads shows its Add button, though its name never says "paragraphs"', async ({ page, context }) => {
    const url = `${HOST}/node/add/unit?unit-heads`;
    await context.route(url, route => route.fulfill({
      status: 200, contentType: 'text/html', body: read('captured/unit.html'),
    }));
    await settingsFor(page);
    await page.goto(url);
    await page.waitForSelector('.d7-proxy-ui-form-host', { timeout: OVERLAY_MOUNT_TIMEOUT });
    const name = 'field_unit_heads_add_more_add_more_bundle_cola_cups_profiles';
    await expect(page.locator(`input[name="${name}"]`)).toBeVisible();
    expect(await page.evaluate(n =>
      Boolean(document.querySelector(`input[name="${n}"]`)!.closest('.d7-relocated-widget')), name)).toBe(true);
  });

  test('a People List moves as one piece, its Title inside it', async ({ page, context }) => {
    /**
     * Reported on vagelos: the People List item's Title sat in a box of its own above the
     * list, apart from the item it belongs to. Real capture of node/26237/edit.
     */
    const url = `${HOST}/node/26237/edit?people-list`;
    await context.route(url, route => route.fulfill({
      status: 200, contentType: 'text/html', body: read('clone/page-people-list.html'),
    }));
    await settingsFor(page);
    await page.goto(url);
    await page.waitForSelector('.d7-proxy-ui-form-host', { timeout: OVERLAY_MOUNT_TIMEOUT });
    await expect(page.locator('input[name="field_page_paragraphs_add_more_add_more"]')).toBeVisible();

    const layout = await page.evaluate(() => {
      const carrierOf = (sel: string) => document.querySelector(sel)?.closest('.d7-relocated-widget') ?? null;
      const list = carrierOf('select[name="field_page_paragraphs_add_more_type"]');
      const sr = (document.querySelector('.d7-proxy-ui-form-host') as HTMLElement).shadowRoot!;
      return {
        titleWithList: list !== null
          && carrierOf('input[name="field_page_paragraphs[und][0][field_title][und][0][value]"]') === list,
        lastPersonWithList: carrierOf('input[name="field_page_paragraphs[und][0][field_persons_paragraphs][und][7][field_person_full_name][und][0][value]"]') === list,
        emptyBoxes: Array.from(sr.querySelectorAll('.d7-slot-host slot'))
          .filter(slot => (slot as HTMLSlotElement).assignedElements().length === 0).length,
      };
    });
    expect(layout).toEqual({ titleWithList: true, lastPersonWithList: true, emptyBoxes: 0 });
  });

  /**
   * Reported: "the redirect menu in the native form is not in the extension menu."
   *
   * The Redirect module's URL redirects tab holds a table and links, no form controls, so
   * it produced no field and the editor dropped it. It now sits in Search & Social, beside
   * the URL alias. Its links open in a new tab, so nothing typed on this form is lost to a
   * click, and without Drupal's `destination`, which would open a second copy of this form.
   */
  test('URL redirects are listed in Search & Social, and open in a new tab', async ({ page, context }) => {
    const url = `${HOST}/node/26237/edit?redirects`;
    await context.route(url, route => route.fulfill({
      status: 200, contentType: 'text/html', body: read('clone/page-people-list.html'),
    }));
    await settingsFor(page);
    await page.goto(url);
    await page.waitForSelector('.d7-proxy-ui-form-host', { timeout: OVERLAY_MOUNT_TIMEOUT });

    const toggle = page.locator(`${UI} aside [data-rail-toggle="search"]`);
    if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click();

    const block = page.locator(`${UI} [data-redirects]`);
    await expect(block).toBeVisible();
    await expect(block.locator('[data-redirect-row]')).toHaveCount(1);
    await expect(block.locator('[data-redirect-row]')).toContainText('/departments-centers/ny-champ/our-team');

    const links = await block.locator('a').evaluateAll(as => as.map(a => ({
      text: (a.textContent ?? '').trim(),
      href: (a as HTMLAnchorElement).href,
      target: a.getAttribute('target'),
    })));
    const add = links.find(l => /^Add redirect/.test(l.text))!;
    const edit = links.find(l => /^Edit/.test(l.text))!;
    const del = links.find(l => /^Delete/.test(l.text))!;
    expect(add.href).toBe(`${HOST}/admin/config/search/redirect/add?redirect=node%2F26237&language=und`);
    expect(edit.href).toBe(`${HOST}/admin/config/search/redirect/edit/54702`);
    expect(del.href).toBe(`${HOST}/admin/config/search/redirect/delete/54702`);
    for (const l of links) expect(l.target, l.text).toBe('_blank');
  });

  test('a node with no redirects still offers Add redirect', async ({ page, context }) => {
    const url = `${HOST}/node/5050/edit?no-redirects`;
    await context.route(url, route => route.fulfill({
      status: 200, contentType: 'text/html', body: read('clone/page-nursing-empty-paragraphs.html'),
    }));
    await settingsFor(page);
    await page.goto(url);
    await page.waitForSelector('.d7-proxy-ui-form-host', { timeout: OVERLAY_MOUNT_TIMEOUT });

    const toggle = page.locator(`${UI} aside [data-rail-toggle="search"]`);
    if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click();

    const block = page.locator(`${UI} [data-redirects]`);
    await expect(block).toContainText('No redirects point to this page.');
    await expect(block.locator('[data-redirect-row]')).toHaveCount(0);
    await expect(block.getByRole('link', { name: /Add redirect/ })).toBeVisible();
  });

  test('a profile can be picked in a related field that already has one', async ({ page, context }) => {
    /**
     * Reported: "I can't select an existing profile in related content."
     *
     * An EDIT form renders a multi-value related field as its existing items plus one
     * empty row, all in one table, relocated as ONE widget. Drupal's type-ahead then
     * inserts its suggestion popup into the form as you type, which triggers the
     * editor's rescan. The rescan treated the empty second row — inside the carrier but
     * not tracked by its own name — as the widget renamed, and handed it the slot.
     */
    const url = `${HOST}/node/add/news?related-edit`;
    const html = read('node-add-news-live.html')
      .replace(
        /<tbody><tr>[\s\S]*?<\/tr><\/tbody>/,
        ['Jane Smith (101)', ''].map((value, delta) => `<tr><td><div class="form-item form-type-textfield">
          <label for="edit-field-services-${delta}">Related Services</label>
          <input type="text" id="edit-field-services-${delta}" name="field_services[und][${delta}][target_id]" value="${value}" class="form-text form-autocomplete" />
        </div></td><td><div class="form-item form-type-select">
          <label for="edit-services-weight-${delta}">Weight for row ${delta + 1}</label>
          <select id="edit-services-weight-${delta}" name="field_services[und][${delta}][_weight]"><option value="0">0</option></select>
        </div></td></tr>`).join('').replace(/^/, '<tbody>') + '</tbody>'
      )
      .replace('</body>', `${DRUPAL_AUTOCOMPLETE}</body>`);
    await context.route(url, route => route.fulfill({ status: 200, contentType: 'text/html', body: html }));

    await settingsFor(page);
    await page.goto(url);
    await expect(page.locator(`${UI} input[aria-label="Title"]`)).toBeVisible();
    await openRailSection(page, 'related');

    const empty = page.locator('input[name="field_services[und][1][target_id]"]');
    await expect(empty).toBeVisible();
    await empty.click();
    await empty.pressSequentially('smi', { delay: 30 });
    // Past the rescan the popup's insertion queues.
    await page.waitForTimeout(500);

    expect(await popupPlacement(page, 'field_services[und][1][target_id]'))
      .toEqual({ shown: true, underInput: true, clickable: true });
    await page.locator('#autocomplete li').click();
    await page.waitForTimeout(500);

    const state = await page.evaluate(() => {
      const form = document.querySelector('form.node-form') as HTMLFormElement;
      const data = new FormData(form);
      const sr = (document.querySelector('.d7-proxy-ui-form-host') as HTMLElement).shadowRoot!;
      const visible = (name: string) => {
        const el = document.querySelector(`input[name="${name}"]`) as HTMLElement;
        return el.getBoundingClientRect().height > 0;
      };
      return {
        first: data.get('field_services[und][0][target_id]'),
        second: data.get('field_services[und][1][target_id]'),
        bothVisible: visible('field_services[und][0][target_id]') && visible('field_services[und][1][target_id]'),
        // No reimplemented text box standing in for either row: one with no type-ahead
        // is exactly what "can't select" looks like.
        lookalikes: sr.querySelectorAll('input[id^="d7-field-field-services"]').length,
      };
    });
    expect(state).toEqual({ first: 'Jane Smith (101)', second: 'John Smithers (202)', bothVisible: true, lookalikes: 0 });
  });

  test('the editor does not inject the standalone widgets it supersedes', async ({ page }) => {
    // They mount as siblings of the native controls, inside the content the editor hides,
    // so with the editor on they would render inside a display:none ancestor — invisible,
    // while still having hidden the native select they replaced.
    await settingsFor(page);
    // This fixture HAS a menu[parent], so the standalone combobox would inject here —
    // which is what makes the guard meaningful. It has no Title field, so wait on the
    // rail header instead.
    await page.goto(`${HOST}/node/123/edit`);
    await expect(page.locator(`${UI} >> text=Everything Else`)).toBeVisible();

    const zeroWidth = await page.evaluate(() =>
      [...document.querySelectorAll('.d7-proxy-ui-container')]
        .filter(h => !h.classList.contains('d7-proxy-ui-form-host'))
        .filter(h => h.getBoundingClientRect().width === 0).length);
    expect(zeroWidth).toBe(0);
  });

  test('the overlay does not duplicate Drupal\'s own field label', async ({ page }) => {
    await inRail(page);
    // Drupal's widget carries its own <label>; ours would read "TEASER IMAGE" above it.
    const count = await page.evaluate(() => {
      const host = document.querySelector('.d7-proxy-ui-form-host')!;
      return host.shadowRoot!.querySelectorAll('.text-eyebrow').length
        ? [...host.shadowRoot!.querySelectorAll('*')]
            .filter(e => /^teaser image$/i.test((e.textContent ?? '').trim())).length
        : 0;
    });
    expect(count).toBe(0);
  });
});

test.describe('D7 Studio: menu parent depth', () => {
  /**
   * The live main menu nests five levels before reaching a leaf. The picker previously
   * filtered options to depth <= 3, which silently removed most of the menu — only
   * top-level items and their immediate children could be chosen.
   *
   * Filtering by depth was wrong at any number: Drupal's menu[parent] select already
   * contains exactly the legal parents, so second-guessing it can only remove valid
   * choices.
   */
  const openMenuSection = async (page: import('@playwright/test').Page, settings: any) => {
    await settings({ nodeEditor: true, combobox: false, htmlExport: false });
    await page.goto(`${HOST}/node/add/page`);
    await expect(page.locator(`${UI} input[aria-label="Title"]`)).toBeVisible();
    await openRailSection(page, 'menu');
    await expect(page.locator(`${UI} input[placeholder="Type to find the parent page"]`)).toBeVisible();
  };

  test('every parent Drupal offers is selectable, at any depth', async ({ page, settings }) => {
    await openMenuSection(page, settings);
    // The row's LABEL, not the whole button: each row also carries its ancestor trail,
    // so matching the button's full text would break on that context by design.
    const labels = await page.locator(`${UI} aside [data-parent-label]`).allInnerTexts();
    // Depth 4 and 5 entries must be present, not just the top two levels.
    for (const deep of ['Active BP Blood Pressure Monitoring', 'Video Tutorial', 'FAQ']) {
      expect(labels.some(t => t.trim() === deep), `"${deep}" should be selectable`).toBe(true);
    }
  });

  /**
   * The bug this covers: picking a parent set menu[parent] on a fieldset Drupal ignores.
   *
   * Drupal 7 gates the whole menu fieldset on menu[enabled] — "Provide a menu link",
   * unchecked by default, with a "Not in menu" summary beside it. With it unchecked,
   * menu_node_save() discards the parent and the link title, so the placement silently
   * fails to persist and the node saves with no menu link at all.
   *
   * Drupal also requires a link title once enabled, so setting only the checkbox trades
   * silent loss for a validation error on save. Both have to be handled for a selection
   * to survive.
   */
  test('selecting a parent enables the menu link, so the placement survives save', async ({ page, settings }) => {
    await openMenuSection(page, settings);
    await expect(page.locator('#edit-menu-enabled')).not.toBeChecked();

    await page.locator(`${UI} aside button`, { hasText: 'Video Tutorial' }).first().click();

    await expect(page.locator('select[name="menu[parent]"]')).not.toHaveValue('');
    await expect(page.locator('#edit-menu-enabled'),
      'Drupal discards the whole fieldset when this is unchecked').toBeChecked();
  });

  test('enabling the menu link gives it a title, which Drupal requires', async ({ page, settings }) => {
    await openMenuSection(page, settings);
    await page.fill(`${UI} input[aria-label="Title"]`, 'Blood Pressure Video Tutorial');
    await page.locator(`${UI} aside button`, { hasText: 'Video Tutorial' }).first().click();

    // Empty link_title with enabled=1 fails Drupal's own validation on submit.
    await expect(page.locator('input[name="menu[link_title]"]'))
      .toHaveValue('Blood Pressure Video Tutorial');
  });

  /**
   * A row carrying only its own title is not enough to choose by.
   *
   * The live main menu has six items called "Our Services", one per specialty. Indentation
   * distinguishes them only while their parents are on screen, and a search shows matches
   * interleaved with dimmed ancestors that scroll away.
   */
  test('a deep parent row names its immediate ancestors', async ({ page, settings }) => {
    await openMenuSection(page, settings);
    await page.fill(`${UI} input[placeholder="Type to find the parent page"]`, 'Video Tutorial');

    const trail = page.locator(`${UI} aside [data-parent-option="main-menu:204"] [data-parent-trail]`);
    await expect(trail).toBeVisible();
    await expect(trail).toContainText('Our Services');
    await expect(trail).toContainText('Active BP Blood Pressure Monitoring');
    // Five ancestors, two shown — the rest are elided rather than wrapping the rail.
    await expect(trail).toContainText('…');
    await expect(trail).not.toContainText('Specialties');
  });

  test('a dimmed context row does not restate its own lineage', async ({ page, settings }) => {
    await openMenuSection(page, settings);
    await page.fill(`${UI} input[placeholder="Type to find the parent page"]`, 'Video Tutorial');

    // Specialties is present only to hold the hierarchy up, so a trail on it is noise.
    await expect(page.locator(`${UI} aside [data-parent-option="main-menu:200"]`)).toBeVisible();
    await expect(
      page.locator(`${UI} aside [data-parent-option="main-menu:200"] [data-parent-trail]`)
    ).toHaveCount(0);
  });

  /**
   * Order matters more than it looks.
   *
   * The Vagelos Page type adds two menu fields of its own — "Menu modal: NID" and
   * "Link tooltip" — which are not advanced, so marking core's attribute fields advanced
   * did not stop them pushing the parent picker to fifth position, below the panel's
   * visible area. The placement control has to lead the section named Menu Placement.
   */
  test('only the link\'s own two controls come before the placement', async ({ page, settings }) => {
    await openMenuSection(page, settings);
    // The design's order is "Provide a menu link", the link title, then Lives under. What
    // must never happen again is a site's own menu fields landing ahead of the placement.
    const before = await page.evaluate(() => {
      const root = document.querySelector('.d7-proxy-ui-form-host')!.shadowRoot!;
      const placement = root.querySelector('aside [data-menu-parent]')!;
      return [...root.querySelectorAll('aside [data-rail-panel="menu"] label')]
        .filter(l => Boolean(l.compareDocumentPosition(placement) & Node.DOCUMENT_POSITION_FOLLOWING))
        .map(l => (l.textContent ?? '').trim());
    });
    expect(before.every(t => /^(Provide a menu link|Menu link title)/i.test(t)), before.join(' | ')).toBe(true);
  });

  test('reports how deep the menu goes', async ({ page, settings }) => {
    await openMenuSection(page, settings);
    // 11 options spanning depths 0..5.
    await expect(page.locator(`${UI} aside >> text=/possible parents, 6 levels deep/`)).toBeVisible();
  });

  test('indentation increases with depth so hierarchy stays readable', async ({ page, settings }) => {
    await openMenuSection(page, settings);
    const pads = await page.evaluate(() => {
      const root = document.querySelector('.d7-proxy-ui-form-host')!.shadowRoot!;
      // Match on the label span, then measure the button that owns it.
      const find = (text: string) => [...root.querySelectorAll('aside [data-parent-label]')]
        .find(l => l.textContent?.trim() === text)
        ?.closest('button') as HTMLElement | undefined;
      return {
        specialties: parseFloat(getComputedStyle(find('Specialties')!).paddingLeft),
        services: parseFloat(getComputedStyle(find('Our Services')!).paddingLeft),
        tutorial: parseFloat(getComputedStyle(find('Video Tutorial')!).paddingLeft),
      };
    });
    expect(pads.services).toBeGreaterThan(pads.specialties);
    expect(pads.tutorial).toBeGreaterThan(pads.services);
  });

  test('a deep parent can be selected and is written to the native select', async ({ page, settings }) => {
    await openMenuSection(page, settings);
    await page.locator(`${UI} aside [data-parent-option="main-menu:204"]`).click();
    await expect(page.locator('#edit-menu-parent')).toHaveValue('main-menu:204');
  });

  test('filtering a deep item keeps its whole ancestor chain visible', async ({ page, settings }) => {
    await openMenuSection(page, settings);
    await page.fill(`${UI} input[placeholder="Type to find the parent page"]`, 'video');
    const labels = (await page.locator(`${UI} aside [data-parent-label]`).allInnerTexts()).map(t => t.trim());
    // The match plus all four ancestors, so the position is never ambiguous.
    for (const crumb of ['Specialties', 'Cardiology & Cardiac Surgery', 'Our Services',
                         'Active BP Blood Pressure Monitoring', 'Video Tutorial']) {
      expect(labels, `"${crumb}" should be retained`).toContain(crumb);
    }
  });

  test('the breadcrumb shows the full path for a deep selection', async ({ page, settings }) => {
    await openMenuSection(page, settings);
    await page.locator(`${UI} aside [data-parent-option="main-menu:204"]`).click();
    // Picking closes the picker; the "Lives under" line is what remains.
    await expect(page.locator(`${UI} aside [data-parent-option]`)).toHaveCount(0);
    const trail = await page.locator(`${UI} aside [data-menu-crumb]`).innerText();
    expect(trail).toContain('Specialties');
    expect(trail).toContain('Our Services');
    expect(trail).toContain('Video Tutorial');
  });
});

test.describe('D7 Studio: parent picker at real scale', () => {
  /**
   * Measured on the live Vagelos form: menu[parent] offers 3,149 options across two menus,
   * nested up to 16 levels. Rendering all of them is slow and useless — nobody scrolls
   * three thousand rows — so above a threshold the list stays empty until the editor types.
   */
  const open = async (page: import('@playwright/test').Page, settings: any) => {
    await settings({ nodeEditor: true, combobox: false, htmlExport: false });
    await page.goto(`${HOST}/node/add/page-bigmenu`);
    await expect(page.locator(`${UI} input[aria-label="Title"]`)).toBeVisible();
    await openRailSection(page, 'menu');
    await expect(page.locator(`${UI} input[placeholder="Type to find the parent page"]`)).toBeVisible();
  };

  const rowCount = (page: import('@playwright/test').Page) =>
    page.locator(`${UI} aside [style*="padding-left"]`).count();

  test('a large menu lists nothing until you type', async ({ page, settings }) => {
    await open(page, settings);
    expect(await rowCount(page)).toBe(0);
    await expect(page.locator(`${UI} aside >> text=/Type above to search/`)).toBeVisible();
  });

  test('it still reports the size and depth of the menu', async ({ page, settings }) => {
    await open(page, settings);
    await expect(page.locator(`${UI} aside >> text=/possible parents, \\d+ levels deep/`).first()).toBeVisible();
  });

  test('typing narrows to matches with their ancestors', async ({ page, settings }) => {
    await open(page, settings);
    await page.fill(`${UI} input[placeholder="Type to find the parent page"]`, 'Detail 7.1');
    const labels = (await page.locator(`${UI} aside [data-parent-label]`).allInnerTexts()).map(t => t.trim());
    expect(labels).toContain('Detail 7.1 Cardiology');
    // Ancestors retained, so the position in a 200-row menu is never ambiguous.
    expect(labels).toContain('Specialty 7');
    expect(labels).toContain('Service 7.1');
  });

  /**
   * Searching a section must reach INTO it.
   *
   * Reported on the live form: typing "ghar" found the Gharavi Lab menu root and one
   * unrelated news item, and nothing else — every page actually inside that section was
   * invisible, because none of them repeat the section's name in their own title. There
   * was no way to place a node under a child of a section you had just found.
   *
   * "Specialty 7" appears in no descendant's own label, only in their ancestry.
   */
  test('searching a parent surfaces the items beneath it', async ({ page, settings }) => {
    await open(page, settings);
    await page.fill(`${UI} input[placeholder="Type to find the parent page"]`, 'Specialty 7');

    const labels = (await page.locator(`${UI} aside [data-parent-label]`).allInnerTexts())
      .map(t => t.trim());
    expect(labels, 'the section itself').toContain('Specialty 7');
    expect(labels, 'a child of it').toContain('Service 7.1');
    expect(labels, 'a grandchild of it').toContain('Detail 7.1 Cardiology');
  });

  test('a descendant found by its ancestry is selectable, not just context', async ({ page, settings }) => {
    // Retained ancestors render dimmed and are still clickable, but a descendant surfaced
    // by the section name has to count as a real match — otherwise the count lies and it
    // reads as scaffolding rather than a result.
    await open(page, settings);
    await page.fill(`${UI} input[placeholder="Type to find the parent page"]`, 'Specialty 7');

    // Detail 7.1 Cardiology — a grandchild of Specialty 7, whose own label contains
    // nothing matching the query.
    const row = page.locator(`${UI} aside [data-parent-option="main-menu:3071"]`);
    await expect(row).toBeVisible();
    await row.click();
    await expect(page.locator('#edit-menu-parent')).toHaveValue('main-menu:3071');
  });

  /**
   * Reported: "it worked but it doesn't look selected."
   *
   * The selected row carried bg-cu-tint — a pale wash that reads as nothing on one row of
   * a scrolling list, especially next to the dimmed context rows. A selection the editor
   * cannot see is a selection they will make twice.
   */
  test('the selected parent is unmistakable, not a faint tint', async ({ page, settings }) => {
    await open(page, settings);
    await page.fill(`${UI} input[placeholder="Type to find the parent page"]`, 'Specialty 7');
    await page.locator(`${UI} aside [data-parent-option="main-menu:3071"]`).click();

    // Picking closes the picker. Reopened, the choice has to be the obvious row.
    await page.locator(`${UI} aside [data-parent-picker-toggle]`).click();
    await page.fill(`${UI} input[placeholder="Type to find the parent page"]`, 'Specialty 7');

    const row = `${UI} aside [data-parent-option="main-menu:3071"]`;
    await expect(page.locator(row)).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator(`${row} svg`), 'a tick, so it does not rely on colour alone')
      .toBeVisible();

    /**
     * Contrast of the selected row's background against an UNSELECTED row's — not
     * against its own text.
     *
     * Two earlier versions of this assertion passed with the old bg-cu-tint restored.
     * The first checked opacity: a pale wash is fully opaque, just invisible. The second
     * checked text-on-background contrast: the old style also set text-cu-blue, giving a
     * perfectly readable 7.2:1. Neither measured the thing that was reported.
     *
     * What "it doesn't look selected" means is that the row does not stand out from its
     * neighbours. cu-tint against white is 1.06:1 — a difference you cannot see across a
     * scrolling list. cu-blue against white is 8.2:1.
     *
     * Polled because these rows carry `transition-colors duration-200`, so a style read
     * the instant after a click is mid-animation and still shows the previous colour.
     */
    await expect.poll(async () => page.evaluate(() => {
      const lum = (c: string) => {
        const p = (c.match(/rgba?\(([^)]+)\)/)?.[1] ?? '255,255,255')
          .split(',').slice(0, 3).map(v => {
            const n = parseFloat(v) / 255;
            return n <= 0.03928 ? n / 12.92 : Math.pow((n + 0.055) / 1.055, 2.4);
          });
        return 0.2126 * p[0] + 0.7152 * p[1] + 0.0722 * p[2];
      };
      /**
       * The PAINTED background, walking up through transparency.
       *
       * Unselected rows set no background of their own, so getComputedStyle returns
       * rgba(0,0,0,0). Read literally that parses as black, which inverted this whole
       * comparison: transparent-vs-blue looked like poor contrast and transparent-vs-tint
       * like excellent contrast, the exact opposite of what a reader sees.
       */
      const painted = (start: Element): string => {
        let node: Element | null = start;
        while (node) {
          const c = getComputedStyle(node).backgroundColor;
          const parts = (c.match(/rgba?\(([^)]+)\)/)?.[1] ?? '').split(',').map(Number);
          const alpha = parts.length > 3 ? parts[3] : 1;
          if (parts.length && alpha > 0.01) return c;
          node = node.parentElement;
        }
        return 'rgb(255, 255, 255)';
      };

      const sr = document.querySelector('.d7-proxy-ui-form-host')!.shadowRoot!;
      const sel = sr.querySelector('aside [data-parent-option][data-selected]');
      const plain = sr.querySelector('aside [data-parent-option]:not([data-selected])');
      if (!sel || !plain) return 0;
      const a = lum(painted(sel));
      const b = lum(painted(plain));
      return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    }), 'the selected row must stand out from an unselected one').toBeGreaterThan(3);
  });

  test('a row trail is not clipped, so the nearest ancestor survives', async ({ page, settings }) => {
    // Clipping cut the trail from the right, which is where the NEAREST ancestor sits —
    // leaving a dangling separator ("in … › Gharavi Lab ›") and losing the useful half.
    await open(page, settings);
    await page.fill(`${UI} input[placeholder="Type to find the parent page"]`, 'Specialty 7');

    const trail = page.locator(
      `${UI} aside [data-parent-option="main-menu:3071"] [data-parent-trail]`
    );
    await expect(trail).toContainText('Service 7.1');
    await expect(trail).not.toHaveText(/›\s*$/);
    const clipped = await trail.evaluate(el => getComputedStyle(el).textOverflow);
    expect(clipped).not.toBe('ellipsis');
  });

  test('a broad query is capped rather than rendering everything', async ({ page, settings }) => {
    await open(page, settings);
    await page.fill(`${UI} input[placeholder="Type to find the parent page"]`, 'e');
    const rows = await rowCount(page);
    expect(rows).toBeGreaterThan(0);
    expect(rows).toBeLessThanOrEqual(120);
    await expect(page.locator(`${UI} aside >> text=/keep typing to narrow/`)).toBeVisible();
  });

  test('a deep match can still be selected and written back', async ({ page, settings }) => {
    await open(page, settings);
    await page.fill(`${UI} input[placeholder="Type to find the parent page"]`, 'Detail 12.1');
    await page.locator(`${UI} aside [data-parent-option="main-menu:3121"]`).click();
    await expect(page.locator('#edit-menu-parent')).toHaveValue('main-menu:3121');
  });

  test('a small menu still lists everything immediately', async ({ page, settings }) => {
    // The threshold must not change behaviour for ordinary menus.
    await settings({ nodeEditor: true, combobox: false, htmlExport: false });
    await page.goto(`${HOST}/node/add/page`);
    await expect(page.locator(`${UI} input[aria-label="Title"]`)).toBeVisible();
    await openRailSection(page, 'menu');
    expect(await rowCount(page)).toBeGreaterThan(0);
    await expect(page.locator(`${UI} aside >> text=/Type above to search/`)).toHaveCount(0);
  });
});

test.describe('D7 Studio: Menu Placement\'s Position list', () => {
  /**
   * The real captured Page form, whose parent select has six top-level links. Their
   * weights come from the menu's admin page, served here with values consistent with the
   * order the capture lists them in — Drupal sorts by weight, then title.
   */
  const URL = `${HOST}/node/add/page?position`;
  const WEIGHTS: Record<string, number> = {
    12216: -10, // About Us
    7191: -5,   // Specialties
    7196: -3,   // Treatments & Conditions
    66935: 0,   // Locations
    66907: 2,   // Find a Doctor
    7231: 5,    // For Patients
  };
  const adminPage = Object.entries(WEIGHTS).map(([mlid, w]) =>
    `<select name="mlid:${mlid}[weight]"><option value="${w}" selected="selected">${w}</option></select>`
  ).join('');

  const open = async (page: Page, context: import('@playwright/test').BrowserContext, settings: any, admin: 'ok' | 'forbidden' = 'ok') => {
    await settings({ nodeEditor: true, combobox: false, htmlExport: false });
    await context.route(URL, route =>
      route.fulfill({ status: 200, contentType: 'text/html', body: read('captured/page.html') }));
    await context.route(`${HOST}/admin/structure/menu/manage/main-menu`, route =>
      admin === 'ok'
        ? route.fulfill({ status: 200, contentType: 'text/html', body: adminPage })
        : route.fulfill({ status: 403, body: 'Access denied' }));
    await page.goto(URL);
    await expect(page.locator(`${UI} input[aria-label="Title"]`)).toBeVisible({ timeout: OVERLAY_MOUNT_TIMEOUT });
  };

  const rowTitles = (page: Page) => page.evaluate(() => {
    const sr = (document.querySelector('.d7-proxy-ui-form-host') as HTMLElement).shadowRoot!;
    return Array.from(sr.querySelectorAll('[data-menu-position="ready"] [data-position-self], [data-menu-position="ready"] [data-position-sibling]'))
      .map(el => (el.hasAttribute('data-position-self') ? '*' : '') + (el.querySelector('.truncate')?.textContent ?? '').trim());
  });

  test('Page opens Menu Placement, and shows the page among its real siblings', async ({ page, context, settings }) => {
    await open(page, context, settings);
    await page.locator(`${UI} input[aria-label="Title"]`).fill('Zebra Clinic');

    // Page is the one type whose rail opens on Menu Placement.
    await expect(page.locator(`${UI} aside [data-rail-toggle="menu"]`)).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator(`${UI} aside [data-menu-position="ready"]`)).toBeVisible();

    // Weight 0 and "Zebra…" sorts after Locations (0, "L") and before Find a Doctor (2).
    await expect.poll(() => rowTitles(page)).toEqual([
      'About Us', 'Specialties', 'Treatments & Conditions', 'Locations', '*Zebra Clinic', 'Find a Doctor', 'For Patients',
    ]);
  });

  test('clicking a link places the page above it, by writing only this page\'s weight', async ({ page, context, settings }) => {
    await open(page, context, settings);
    await page.locator(`${UI} input[aria-label="Title"]`).fill('Zebra Clinic');
    await expect(page.locator(`${UI} aside [data-menu-position="ready"]`)).toBeVisible();

    await page.locator(`${UI} aside [data-position-sibling="7191"]`).click();

    // Between About Us (-10) and Specialties (-5): the offered weight nearest the gap.
    await expect(page.locator('#edit-menu-weight')).toHaveValue('-7');
    await expect.poll(() => rowTitles(page)).toEqual([
      'About Us', '*Zebra Clinic', 'Specialties', 'Treatments & Conditions', 'Locations', 'Find a Doctor', 'For Patients',
    ]);
    // Placing the page puts it in the menu, or Drupal would discard the weight on save.
    await expect(page.locator('#edit-menu-enabled')).toBeChecked();
    await expect(page.locator(`${UI} aside [data-menu-weight]`)).toHaveText('Weight -7');
  });

  test('the arrows move it one place at a time', async ({ page, context, settings }) => {
    await open(page, context, settings);
    await page.locator(`${UI} input[aria-label="Title"]`).fill('Zebra Clinic');
    await expect(page.locator(`${UI} aside [data-menu-position="ready"]`)).toBeVisible();

    await page.locator(`${UI} aside [data-position-self] button[aria-label="Move down"]`).click();
    // Past Find a Doctor (2), still before For Patients (5).
    await expect(page.locator('#edit-menu-weight')).toHaveValue('3');
    await page.locator(`${UI} aside [data-position-self] button[aria-label="Move up"]`).click();
    await page.locator(`${UI} aside [data-position-self] button[aria-label="Move up"]`).click();
    // Back past Find a Doctor and then Locations: between Treatments (-3) and Locations (0).
    await expect(page.locator('#edit-menu-weight')).toHaveValue('-1');
  });

  test('the "Lives under" box itself opens the parent picker', async ({ page, context, settings }) => {
    await open(page, context, settings);
    /**
     * Reported: "I can't select the parent item." The box showing the current parent was
     * drawn like a field but was inert — only a small "Change" link beside its label
     * opened the picker. Whatever looks like the control has to be the control.
     */
    await page.locator(`${UI} aside [data-menu-crumb]`).click();
    const filter = page.locator(`${UI} input[placeholder="Type to find the parent page"]`);
    await expect(filter).toBeVisible();

    await filter.fill('Specialties');
    await page.locator(`${UI} aside [data-parent-option="main-menu:7191"]`).click();
    await expect(page.locator('#edit-menu-parent')).toHaveValue('main-menu:7191');
    await expect(page.locator(`${UI} aside [data-menu-crumb]`)).toContainText('Specialties');
  });

  test('when the menu cannot be read, the native weight is offered instead', async ({ page, context, settings }) => {
    await open(page, context, settings, 'forbidden');
    const fallback = page.locator(`${UI} aside [data-menu-position="unavailable"]`);
    await expect(fallback).toBeVisible();
    // The real -50…50 select, still writing to Drupal's own control — and showing a
    // negative weight as negative, not as a positive number indented one level.
    const select = fallback.locator('select');
    await expect(select.locator('option[value="-4"]')).toHaveText('-4');
    await select.selectOption({ value: '-4' });
    await expect(page.locator('#edit-menu-weight')).toHaveValue('-4');
  });
});

test.describe('D7 Studio: rarely-used fields collapse', () => {
  /**
   * The live Page form's Menu Placement section filled with menu-attribute fields — ID,
   * Name, Relationship, Classes, Style, Target, Access key, Section style, Modal nid —
   * each with help text, which buried the parent picker the section exists for.
   *
   * They collapse rather than disappear: rarely is not never, and a section that silently
   * omits fields is worse than a long one.
   */
  const openMenu = async (page: import('@playwright/test').Page, settings: any) => {
    await settings({ nodeEditor: true, combobox: false, htmlExport: false });
    await page.goto(`${HOST}/node/add/page`);
    await expect(page.locator(`${UI} input[aria-label="Title"]`)).toBeVisible();
    await openRailSection(page, 'menu');
    await expect(page.locator(`${UI} input[placeholder="Type to find the parent page"]`)).toBeVisible();
  };

  test('menu-attribute fields are hidden behind a disclosure by default', async ({ page, settings }) => {
    await openMenu(page, settings);

    // The placement is visible; the attribute fields are not.
    await expect(page.locator(`${UI} aside >> text=Lives under`)).toBeVisible();
    await expect(page.locator(`${UI} [data-advanced-fields]`)).toHaveCount(0);
    await expect(page.locator(`${UI} aside >> text=/Show 9 rarely-used fields/`)).toBeVisible();
  });

  test('they are reachable and editable once revealed', async ({ page, settings }) => {
    await openMenu(page, settings);
    await page.locator(`${UI} aside button`, { hasText: /Show 9 rarely-used fields/ }).click();

    await expect(page.locator(`${UI} [data-advanced-fields]`)).toBeVisible();
    // And they still write through to the native inputs.
    const classes = page.locator(`${UI} [data-advanced-fields] input`).nth(3);
    await classes.fill('promo-link');
    const written = await page.evaluate(() =>
      (document.getElementById('edit-menu-attr-class') as HTMLInputElement).value);
    expect(written).toBe('promo-link');
  });

  test('the section header says where the page will appear, with nothing clicked', async ({ page, settings }) => {
    await settings({ nodeEditor: true, combobox: false, htmlExport: false });
    await page.goto(`${HOST}/node/add/page`);
    await expect(page.locator(`${UI} input[aria-label="Title"]`)).toBeVisible();
    // The condensed header carries the panel's current answer, not a field count: this
    // fixture's "Provide a menu link" is unchecked, so the page is not in the menu.
    await expect(page.locator(`${UI} aside [data-rail-toggle="menu"] [data-panel-summary]`))
      .toHaveText('Not in the menu');
  });

  test('collapsing does not remove them from the form', async ({ page, settings }) => {
    // They must still submit while collapsed — hiding a field in the overlay must not
    // change what Drupal receives.
    await openMenu(page, settings);
    const submitted = await page.evaluate(() =>
      new FormData(document.querySelector('form.node-form') as HTMLFormElement)
        .has('menu[options][attributes][class]'));
    expect(submitted).toBe(true);
  });
});

test.describe('D7 Studio: safe defaults', () => {
  test('the two-pane editor is OFF by default, leaving the native form intact', async ({ page }) => {
    // It replaces an entire live editing form on discovery rules that are not yet
    // validated against real markup, so it must not be on for a fresh install.
    await page.goto(`${HOST}/node/add/news`);
    await expect(page.locator('form.node-form')).toBeVisible();
    await expect(page.locator('#edit-title-field')).toBeVisible();
  });

  test('turning the editor on replaces the form but keeps the native inputs', async ({ page, settings }) => {
    await settings({ nodeEditor: true });
    await page.goto(`${HOST}/node/add/news`);

    await expect(page.locator(`${UI} input[aria-label="Title"]`)).toBeVisible();
    // The form stays displayed and its ORIGINAL CONTENT is hidden instead. Hiding the
    // form itself would make relocated widgets unrevealable, since a descendant of a
    // display:none ancestor cannot be shown.
    await expect(page.locator('form.node-form')).toBeVisible();
    await expect(page.locator('form.node-form [data-d7-hidden]').first()).toBeAttached();
    // Hidden, never removed: the overlay writes to these and Drupal's submit saves them.
    await expect(page.locator('#edit-title-field')).toHaveCount(1);

    await page.fill(`${UI} input[aria-label="Title"]`, 'Ablation outcomes at five years');
    await expect(page.locator('#edit-title-field')).toHaveValue('Ablation outcomes at five years');
  });

  /**
   * The other direction, which nothing covered.
   *
   * PrimaryField and FieldControl read their value once, in a useState initializer, and
   * never again — no effect, no observer, no listener. So anything that writes to the
   * native input behind the overlay is invisible: the import applies a title to
   * Drupal's real field, the overlay keeps showing the empty box it captured at mount,
   * and an empty title box is indistinguishable from an import that failed.
   *
   * This reproduces exactly what fieldBinding.writeValue() does — assign, then dispatch
   * the bubbling input/change pair from notify().
   */
  test('the overlay reflects a value written to the native field behind it', async ({ page, settings }) => {
    await settings({ nodeEditor: true });
    await page.goto(`${HOST}/node/add/news`);
    await expect(page.locator(`${UI} input[aria-label="Title"]`)).toBeVisible();
    await expect(page.locator(`${UI} input[aria-label="Title"]`)).toHaveValue('');

    await page.evaluate(() => {
      const el = document.querySelector('#edit-title-field') as HTMLInputElement;
      el.value = 'Predicting Progression of IgA Nephropathy';
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    });

    await expect(page.locator(`${UI} input[aria-label="Title"]`))
      .toHaveValue('Predicting Progression of IgA Nephropathy');
  });

  test('the schema diagnostic is off by default and on when enabled', async ({ page, settings }) => {
    const logs: string[] = [];
    page.on('console', m => logs.push(m.text()));

    await page.goto(`${HOST}/node/add/news`);
    await expect(page.locator('#edit-title-field')).toBeVisible();
    expect(logs.some(l => l.includes('Form schema'))).toBe(false);

    await settings({ debugSchema: true });
    await page.reload();
    await expect(page.locator('#edit-title-field')).toBeVisible();
    await expect.poll(() => logs.some(l => l.includes('content type: news'))).toBe(true);
  });
});

test.describe('Feature 5: the body keeps Drupal\'s real rich text editor', () => {
  /**
   * The body used to render a plain textarea beneath a row of grey aria-hidden spans
   * reading "B I Link H2 H3 List Table Image". None of them did anything, so the field
   * had no formatting controls at all.
   *
   * These assert the real editor is moved into the overlay and rebuilt there, rather
   * than a toolbar being reimplemented — the site's own button list is the point, and a
   * reimplementation could never know it.
   */
  const openBody = async (page: import('@playwright/test').Page) => {
    await page.goto(`${HOST}/node/add/news-ckeditor`);
    await page.waitForSelector('.d7-proxy-ui-form-host', { timeout: OVERLAY_MOUNT_TIMEOUT });
    // The rebuild is bracketed by two async hops through the service worker.
    await page.waitForFunction(
      () => !!document.querySelector('.cke'),
      undefined,
      { timeout: RICH_EDITOR_TIMEOUT }
    );
  };

  test('the editor is rebuilt inside the overlay, carrying the site\'s own buttons', async ({ page, settings }) => {
    await settings({ nodeEditor: true, combobox: false, htmlExport: false });
    await openBody(page);

    const state = await page.evaluate(() => {
      const host = document.querySelector('.d7-proxy-ui-form-host') as HTMLElement;
      const cke = document.querySelector('.cke') as HTMLElement;
      const buttons = Array.from(cke.querySelectorAll('.cke_button')).map(b => b.textContent);
      return {
        // Inside the overlay host, not left behind in the hidden form content.
        insideOverlay: !!cke.closest('.d7-proxy-ui-form-host'),
        // And still inside the form, or it would not be submitted.
        insideForm: !!cke.closest('form'),
        slot: cke.closest('[slot]')?.getAttribute('slot') ?? null,
        buttons,
        instances: Object.keys((window as any).CKEDITOR.instances),
        hostHasSlotted: host.querySelectorAll('[slot]').length,
      };
    });

    expect(state.insideOverlay).toBe(true);
    expect(state.insideForm).toBe(true);
    expect(state.slot).toBeTruthy();
    // The site's configured buttons, not a default set we invented.
    expect(state.buttons).toEqual(['Bold', 'Italic', 'Link', 'Format', 'BulletedList', 'CU Media']);
    expect(state.instances).toEqual(['edit-body-value']);
  });

  test('Title stays above the relocated body after the editor rescans the form', async ({ page, settings }) => {
    await settings({ nodeEditor: true, combobox: false, htmlExport: false });
    await openBody(page);

    // Any later change to the form queues the editor's debounced rescan — on a live site
    // CKEditor's own late setup and Drupal's AJAX both do. That rescan re-walked the form
    // with the body already sitting in the host at the top of it, and re-rendered Body
    // above Title. Stand in for that change here, since nothing else in this fixture
    // touches the form once the overlay is up.
    await page.evaluate(() => {
      document.querySelector('form')!.appendChild(document.createElement('div'));
    });
    await page.waitForTimeout(1000);

    const titleFirst = await page.evaluate(() => {
      const sr = (document.querySelector('.d7-proxy-ui-form-host') as HTMLElement).shadowRoot!;
      const title = sr.querySelector('input[aria-label^="Title"]')!;
      const body = sr.querySelector('slot[name^="field-body"]')!;
      return Boolean(title.compareDocumentPosition(body) & Node.DOCUMENT_POSITION_FOLLOWING);
    });

    expect(titleFirst).toBe(true);
  });

  test('the projecting slot exists, so the editor is actually rendered', async ({ page, settings }) => {
    await settings({ nodeEditor: true, combobox: false, htmlExport: false });
    await openBody(page);

    // An unslotted light-DOM child of a shadow host is not rendered AT ALL, so a
    // relocated editor with no matching slot would be invisible while still submitting.
    const rendered = await page.evaluate(() => {
      const host = document.querySelector('.d7-proxy-ui-form-host') as HTMLElement;
      const sr = host.shadowRoot!;
      const slotNames = new Set(
        Array.from(sr.querySelectorAll('slot')).map(s => s.getAttribute('name'))
      );
      const relocated = Array.from(host.children)
        .map(c => c.getAttribute('slot'))
        .filter(Boolean) as string[];
      const cke = document.querySelector('.cke') as HTMLElement;
      return {
        orphans: relocated.filter(n => !slotNames.has(n)),
        editorHasSize: cke.getBoundingClientRect().height > 0,
      };
    });

    expect(rendered.orphans).toEqual([]);
    expect(rendered.editorHasSize).toBe(true);
  });

  test('content survives the move, which a bare reparent would have destroyed', async ({ page, settings }) => {
    await settings({ nodeEditor: true, combobox: false, htmlExport: false });
    await openBody(page);

    // The editing surface is an iframe; moving one reloads it. Detaching before the move
    // and rebuilding after is what keeps the text.
    const data = await page.evaluate(() =>
      (window as any).CKEDITOR.instances['edit-body-value'].getData());
    expect(data).toContain('Original body text.');
  });

  test('no fake toolbar is drawn anywhere in the overlay', async ({ page, settings }) => {
    await settings({ nodeEditor: true, combobox: false, htmlExport: false });
    await openBody(page);

    // The old mock strip rendered these as aria-hidden spans. Nothing in the shadow tree
    // should claim to be a formatting control that isn't one.
    const fakes = await page.evaluate(() => {
      const sr = (document.querySelector('.d7-proxy-ui-form-host') as HTMLElement).shadowRoot!;
      return Array.from(sr.querySelectorAll('[aria-hidden="true"]'))
        .map(el => (el.textContent || '').trim())
        .filter(t => ['B', 'I', 'Link', 'H2', 'H3', 'List', 'Table', 'Image'].includes(t));
    });
    expect(fakes).toEqual([]);
  });

  test('the local draft records what was typed into the editor, not the stale textarea', async ({ page, settings }) => {
    await settings({ nodeEditor: true, combobox: false, htmlExport: false });
    await openBody(page);

    // A rich editor holds content in its own object until submit. Typing here mimics
    // that: the textarea still says "Original body text." afterwards.
    await page.evaluate(() =>
      (window as any).CKEDITOR.instances['edit-body-value'].setData('<p>Typed into the editor.</p>'));

    const stale = await page.evaluate(() =>
      (document.getElementById('edit-body-value') as HTMLTextAreaElement).value);
    expect(stale).toContain('Original body text.');

    // The autosave beat is 5s, and it syncs the editors before reading.
    await page.waitForFunction(
      () => (document.getElementById('edit-body-value') as HTMLTextAreaElement)
        .value.includes('Typed into the editor.'),
      undefined,
      { timeout: 20000 }
    );
  });
});

test.describe('Feature 5: a chosen image shows as selected', () => {
  /**
   * The reported symptom: uploading put the file in the library and it attached on save,
   * but the editor never showed it as selected.
   *
   * Cause was the wrapper climb. Media names its launcher media[field_image_teaser_und_0]
   * and its siblings field_image_teaser[und][0][fid]; a prefix test against baseName
   * `field_image_teaser` rejected the launcher's own name, so only the innermost
   * .form-item moved and Drupal's ajax wrapper stayed in the hidden form. The thumbnail
   * was then rendered into the hidden region — correct data, invisible UI.
   */
  const open = async (page: import('@playwright/test').Page, settings: (v: Record<string, unknown>) => Promise<void>) => {
    await settings({ nodeEditor: true, combobox: false, htmlExport: false });
    await page.goto(`${HOST}/node/add/news-media`);
    await page.waitForSelector('.d7-proxy-ui-form-host', { timeout: OVERLAY_MOUNT_TIMEOUT });
  };

  test('the whole widget moves, including the ajax wrapper and the hidden fid', async ({ page, settings }) => {
    await open(page, settings);

    const state = await page.evaluate(() => {
      const wrapper = document.getElementById('edit-field-image-teaser-und-0-ajax-wrapper')!;
      const fid = document.querySelector('input[name="field_image_teaser[und][0][fid]"]')!;
      return {
        wrapperInOverlay: !!wrapper.closest('.d7-proxy-ui-form-host'),
        fidInOverlay: !!fid.closest('.d7-proxy-ui-form-host'),
        // Still inside the form, or nothing would submit.
        fidInForm: !!fid.closest('form'),
        // Not stranded in the region we hid.
        fidHidden: !!fid.closest('[data-d7-hidden]'),
      };
    });

    expect(state).toEqual({
      wrapperInOverlay: true, fidInOverlay: true, fidInForm: true, fidHidden: false,
    });
  });

  test('the neighbouring image field is not swallowed by the climb', async ({ page, settings }) => {
    await open(page, settings);

    // Each field needs its own carrier, or one slot would try to project both.
    const slots = await page.evaluate(() => {
      const host = document.querySelector('.d7-proxy-ui-form-host') as HTMLElement;
      return Array.from(host.children)
        .map(c => c.getAttribute('slot'))
        .filter(Boolean);
    });

    expect(slots).toContain('field-media-field-image-teaser-und-0-');
    expect(slots).toContain('field-media-field-image-hero-und-0-');
  });

  test('after selection the thumbnail is visible in the overlay, not in the hidden form', async ({ page, settings }) => {
    await open(page, settings);

    const result = await page.evaluate(() =>
      (window as any).simulateMediaSelect('teaser', '9911', 'campus-quad.jpg'));
    expect(result).toBe('replaced');

    // A collapsed section renders no <slot>, so nothing projected into one has a box.
    // Multimedia is expanded in the left column, but expand the rest anyway so this test
    // measures the widget rather than the layout.
    await expandAll(page);

    const shown = await page.evaluate(() => {
      const preview = document.querySelector('.preview-teaser') as HTMLElement | null;
      if (!preview) return { found: false };
      const carrier = preview.closest('[slot]');
      return {
        found: true,
        inOverlay: !!preview.closest('.d7-proxy-ui-form-host'),
        // The carrier survived Drupal replacing its own wrapper, so this is still projected.
        stillSlotted: !!carrier,
        inHiddenRegion: !!preview.closest('[data-d7-hidden]'),
        rendered: preview.getBoundingClientRect().height > 0,
        filename: preview.querySelector('.filename')?.textContent,
      };
    });

    expect(shown.found).toBe(true);
    expect(shown.inOverlay).toBe(true);
    expect(shown.stillSlotted).toBe(true);
    expect(shown.inHiddenRegion).toBe(false);
    expect(shown.rendered).toBe(true);
    expect(shown.filename).toBe('campus-quad.jpg');
  });

  test('the fid from the selection is what the form would submit', async ({ page, settings }) => {
    await open(page, settings);
    await page.evaluate(() => (window as any).simulateMediaSelect('teaser', '9911', 'campus-quad.jpg'));

    const submitted = await page.evaluate(() => {
      const form = document.querySelector('form') as HTMLFormElement;
      const data = new FormData(form);
      return {
        fid: data.get('field_image_teaser[und][0][fid]'),
        // A duplicate empty copy left behind would override this on the server.
        copies: form.querySelectorAll('input[name="field_image_teaser[und][0][fid]"]').length,
      };
    });

    expect(submitted).toEqual({ fid: '9911', copies: 1 });
  });
});

test.describe('Feature 5: an existing article can still change its image', () => {
  /**
   * Reported from columbiadoctors.org/node/18948/edit: no option to change the image.
   *
   * The Multimedia section was absent from the rail entirely. A populated Media widget
   * has no visible control — the file is a hidden fid, and Remove/Edit are submit
   * buttons — and the walker drops hidden and submit inputs as structural. With nothing
   * left, the field did not exist, so the section that would have held it was never
   * rendered and there was no route to the image at all.
   */
  const open = async (page: import('@playwright/test').Page, settings: (v: Record<string, unknown>) => Promise<void>) => {
    await settings({ nodeEditor: true, combobox: false, htmlExport: false, debugSchema: true });
    await page.goto(`${HOST}/node/18948/edit`);
    await page.waitForSelector('.d7-proxy-ui-form-host', { timeout: OVERLAY_MOUNT_TIMEOUT });
    await expandAll(page);
  };

  test('the Multimedia section appears, in the writing column and already open', async ({ page, settings }) => {
    await open(page, settings);
    // In the left column with no toggle: the image is part of the article, and behind a
    // rail toggle it was reported missing twice.
    const block = page.locator(`${UI} [data-left-section="multimedia"]`);
    await expect(block).toBeVisible();
    await expect(block).toContainText('Multimedia');
    await expect(page.locator(`${UI} aside`)).not.toContainText('Multimedia');
  });

  test('both attached images are found, with their real labels', async ({ page, settings }) => {
    await open(page, settings);
    // Drupal's OWN label is what shows, and it lives in the light DOM being projected —
    // the overlay suppresses its own label for relocated widgets rather than printing it
    // twice. So shadowRoot.textContent is the wrong place to look; the host's children
    // are the right one.
    const labels = await page.evaluate(() => {
      const host = document.querySelector('.d7-proxy-ui-form-host') as HTMLElement;
      const visible = Array.from(host.querySelectorAll('label'))
        .filter(l => (l as HTMLElement).getBoundingClientRect().height > 0)
        .map(l => (l.textContent || '').trim());
      return {
        teaser: visible.includes('Teaser Image'),
        hero: visible.includes('Hero Image'),
        // And exactly once each, not doubled by our own label.
        teaserCount: visible.filter(t => t === 'Teaser Image').length,
      };
    });
    expect(labels).toEqual({ teaser: true, hero: true, teaserCount: 1 });
  });

  test('Drupal\'s own Remove and Edit buttons are reachable, which is how you change it', async ({ page, settings }) => {
    await open(page, settings);

    const controls = await page.evaluate(() => {
      const remove = document.querySelector('input[name="field_image_teaser_und_0_remove_button"]') as HTMLElement | null;
      const edit = document.querySelector('input[name="field_image_teaser_und_0_edit_button"]') as HTMLElement | null;
      const thumb = document.querySelector('.preview-teaser') as HTMLElement | null;
      return {
        removeInOverlay: !!remove?.closest('.d7-proxy-ui-form-host'),
        removeVisible: !!remove && remove.getBoundingClientRect().height > 0,
        editInOverlay: !!edit?.closest('.d7-proxy-ui-form-host'),
        thumbVisible: !!thumb && thumb.getBoundingClientRect().height > 0,
        filename: thumb?.querySelector('.filename')?.textContent,
      };
    });

    expect(controls.removeInOverlay).toBe(true);
    expect(controls.removeVisible).toBe(true);
    expect(controls.editInOverlay).toBe(true);
    expect(controls.thumbVisible).toBe(true);
    expect(controls.filename).toBe('puberty-study-teaser.jpg');
  });

  test('removing the hero leaves its widget on screen, ready for a new image', async ({ page, settings }) => {
    await open(page, settings);

    /**
     * Reported: removing the hero image made the whole widget vanish until the node was
     * saved and reopened. Remove renders the EMPTY widget, which walks as a differently
     * named field (media[field_image_hero_und_0], not field_image_hero[und][0][fid]), so
     * the editor's rescan dropped the old field's slot — hiding the relocated widget —
     * and could not relocate the "new" one, which was already inside the overlay.
     */
    await page.locator('.d7-proxy-ui-form-host input[name="field_image_hero_und_0_remove_button"]').click();
    await expect(page.locator('.d7-proxy-ui-form-host .preview-hero')).toHaveCount(0);
    // Past the rescan's debounce, so the re-render has happened.
    await page.waitForTimeout(1000);

    const state = await page.evaluate(() => {
      const host = document.querySelector('.d7-proxy-ui-form-host') as HTMLElement;
      const slots = new Set(
        Array.from(host.shadowRoot!.querySelectorAll('slot')).map(s => s.getAttribute('name'))
      );
      const browse = host.querySelector('a.launcher[data-field="hero"]') as HTMLElement | null;
      const label = Array.from(host.querySelectorAll('label'))
        .find(l => (l.textContent || '').trim() === 'Hero Image') as HTMLElement | undefined;
      return {
        browseVisible: !!browse && browse.getBoundingClientRect().height > 0,
        labelVisible: !!label && label.getBoundingClientRect().height > 0,
        orphans: Array.from(host.children)
          .map(c => c.getAttribute('slot'))
          .filter((n): n is string => !!n && !slots.has(n)),
      };
    });

    expect(state).toEqual({ browseVisible: true, labelVisible: true, orphans: [] });
    await expect(page.locator(`${UI} [data-left-section="multimedia"]`)).toBeVisible();

    // And the new image, which renames the field back to its hidden fid.
    await page.locator('.d7-proxy-ui-form-host a.launcher[data-field="hero"]').click();
    await expect(page.locator('.d7-proxy-ui-form-host .preview-hero')).toBeVisible();
    await page.waitForTimeout(1000);
    await expect(page.locator('.d7-proxy-ui-form-host .preview-hero')).toBeVisible();
    const fid = await page.evaluate(() =>
      new FormData(document.querySelector('form') as HTMLFormElement).get('field_image_hero[und][0][fid]'));
    expect(fid).toBe('50001');
  });

  test('the existing fid is preserved, so saving does not detach the image', async ({ page, settings }) => {
    await open(page, settings);

    // The failure mode to guard against: surfacing the field but losing its value, which
    // would silently strip the image from a published article on save.
    const submitted = await page.evaluate(() => {
      const data = new FormData(document.querySelector('form') as HTMLFormElement);
      return {
        teaser: data.get('field_image_teaser[und][0][fid]'),
        hero: data.get('field_image_hero[und][0][fid]'),
      };
    });
    expect(submitted).toEqual({ teaser: '44120', hero: '44121' });
  });

  test('the form-level hidden inputs are still not mistaken for fields', async ({ page, settings }) => {
    await open(page, settings);
    const railText = await page.evaluate(() => {
      const sr = (document.querySelector('.d7-proxy-ui-form-host') as HTMLElement).shadowRoot!;
      return (sr.textContent || '').replace(/\s+/g, ' ');
    });
    // Recovering hidden fids must not also surface form_build_id and friends.
    expect(railText).not.toContain('form_build_id');
    expect(railText).not.toContain('form_token');
  });
});

test.describe('Feature 5: a content type other than News', () => {
  /**
   * Specialty, from columbiadoctors.org/node/17176/edit. The rail is assembled from
   * whichever fields a form actually has, so nothing should be News-specific — these
   * guard that, and cover the duplicate "Summary" this content type revealed.
   */
  const open = async (page: import('@playwright/test').Page, settings: (v: Record<string, unknown>) => Promise<void>) => {
    await settings({ nodeEditor: true, combobox: false, htmlExport: false });
    await page.goto(`${HOST}/node/17176/edit`);
    await page.waitForSelector('.d7-proxy-ui-form-host', { timeout: OVERLAY_MOUNT_TIMEOUT });
  };

  test('only one Summary claims to be the meta description', async ({ page, settings }) => {
    await open(page, settings);
    const claims = await page.evaluate(() => {
      const sr = (document.querySelector('.d7-proxy-ui-form-host') as HTMLElement).shadowRoot!;
      const text = (sr.textContent || '');
      return (text.match(/Doubles as the meta description/g) ?? []).length;
    });
    expect(claims).toBe(1);
  });

  test('a summary folded out of the overlay is still present and editable', async ({ page, settings }) => {
    /**
     * Dropping a field would be worse than mislabelling it: it would be unreachable.
     *
     * This used to assert it of field_specialty_summary, which the captured forms proved
     * does not exist. The principle is unchanged and the real subject is core's
     * body[und][0][summary]: foldTextWidgetParts removes it from the SCHEMA because the
     * body carries a rich editor, and the form must still carry and submit it.
     */
    await open(page, settings);
    const folded = await page.evaluate(() => {
      const el = document.querySelector(
        'textarea[name="body[und][0][summary]"]') as HTMLTextAreaElement | null;
      return { present: !!el, disabled: el?.disabled ?? null };
    });
    expect(folded).toEqual({ present: true, disabled: false });
  });

  test('the SEO fields form on this content type too, under Search & Social', async ({ page, settings }) => {
    await open(page, settings);
    // URL, SEO & Sitemap folded into Search & Social: its fields sit behind "Override".
    await expect(page.locator(`${UI} aside [data-seo-override]`)).toBeVisible();
    await openRailSection(page, 'seo');
    await expect(page.locator(`${UI} aside [data-seo-fields]`)).toBeVisible();
  });

  test('the metatag and path fields are reachable once that section is open', async ({ page, settings }) => {
    await open(page, settings);
    await expandAll(page);
    const seo = await page.evaluate(() => {
      const sr = (document.querySelector('.d7-proxy-ui-form-host') as HTMLElement).shadowRoot!;
      const t = (sr.textContent || '').replace(/\s+/g, ' ');
      return {
        // Drupal's "Page title" IS metatags[…][title], which now leads the rail in the
        // Search section under a label saying what it actually controls.
        searchTitle: t.includes('Search result title'),
        alias: t.includes('URL alias'),
      };
    });
    expect(seo).toEqual({ searchTitle: true, alias: true });
  });
});

test.describe('Feature 5: the body owns its editor and its summary', () => {
  /**
   * Reported from columbiadoctors.org/node/17176/edit: the body showed raw HTML source in
   * a plain box labelled "Body (Edit summary)", with an extra "Summary" field beside the
   * two real ones.
   *
   * All of it came from core's text_textarea_with_summary, which this fixture had been
   * modelling wrongly. It is ONE widget of three controls that all collapse to the base
   * name `body` — value, Edit-summary textarea, text-format select — with the summary
   * nested inside the value's form-item and an "(Edit summary)" toggle appended to the
   * value's own label. Read as peers, that produced three separate fields and a label of
   * "Body (Edit summary)"; and because hasRichEditor searched the shared wrapper, all
   * three claimed the body's editor.
   *
   * The body is the field with the editor. The summary is a plain teaser that doubles as
   * the meta description and must NOT get one.
   */
  const open = async (page: import('@playwright/test').Page, settings: (v: Record<string, unknown>) => Promise<void>) => {
    const errors: string[] = [];
    page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
    await settings({ nodeEditor: true, combobox: false, htmlExport: false, debugSchema: true });
    await page.goto(`${HOST}/node/17176/edit`);
    await page.waitForSelector('.d7-proxy-ui-form-host', { timeout: OVERLAY_MOUNT_TIMEOUT });
    await page.waitForFunction(() => !!document.querySelector('.cke'), undefined, { timeout: RICH_EDITOR_TIMEOUT });
    return errors;
  };

  test('nothing is reported as invisible', async ({ page, settings }) => {
    const errors = await open(page, settings);
    await page.waitForTimeout(1200); // the orphan check runs a couple of frames after mount
    expect(errors.filter(e => /INVISIBLE|no matching slot/i.test(e))).toEqual([]);
  });

  test('every relocated widget has a slot once sections are open', async ({ page, settings }) => {
    await open(page, settings);
    await expandAll(page);
    const audit = await page.evaluate(() => {
      const host = document.querySelector('.d7-proxy-ui-form-host') as HTMLElement;
      const sr = host.shadowRoot!;
      const rendered = new Set(Array.from(sr.querySelectorAll('slot')).map(s => s.getAttribute('name')));
      const relocated = Array.from(host.children).map(c => c.getAttribute('slot')).filter(Boolean) as string[];
      return { relocated: relocated.length, orphans: relocated.filter(n => !rendered.has(n)) };
    });
    expect(audit.orphans).toEqual([]);
    expect(audit.relocated).toBeGreaterThan(0);
  });

  test('the body editor is on screen, and its content survived', async ({ page, settings }) => {
    await open(page, settings);
    const state = await page.evaluate(() => {
      const cke = document.querySelector('.cke_editor_edit-body-und-0-value') as HTMLElement | null;
      return {
        present: !!cke,
        inOverlay: !!cke?.closest('.d7-proxy-ui-form-host'),
        visible: !!cke && cke.getBoundingClientRect().height > 0,
        toolbar: cke?.querySelectorAll('.cke_button').length ?? 0,
        data: (window as any).CKEDITOR.instances['edit-body-und-0-value']?.getData(),
      };
    });
    expect(state.present).toBe(true);
    expect(state.inOverlay).toBe(true);
    expect(state.visible).toBe(true);
    // The site's own buttons, not a reimplementation of them.
    expect(state.toolbar).toBeGreaterThan(0);
    expect(state.data).toContain('Our Mission');
  });

  test('the body is not rendered as a plain textarea of HTML source', async ({ page, settings }) => {
    await open(page, settings);
    // What was actually reported: tags visible in a box with no toolbar. The native
    // textarea still exists and still submits, but it must not be the visible control.
    const source = await page.evaluate(() => {
      const ta = document.getElementById('edit-body-und-0-value') as HTMLTextAreaElement;
      return { exists: !!ta, visible: ta.getBoundingClientRect().height > 0 };
    });
    expect(source).toEqual({ exists: true, visible: false });
  });

  test('the Edit-summary textarea travels with the body, not as its own field', async ({ page, settings }) => {
    await open(page, settings);
    const summary = await page.evaluate(() => {
      const ta = document.getElementById('edit-body-und-0-summary') as HTMLTextAreaElement;
      const host = document.querySelector('.d7-proxy-ui-form-host') as HTMLElement;
      const sr = host.shadowRoot!;
      return {
        // Still on the form, so it still submits.
        // This fixture's form is id="specialty-node-form" — it has no .node-form class,
        // which is exactly why findNodeForm() also matches on the id suffix.
        submits: new FormData(document.querySelector('form[id$="-node-form"]') as HTMLFormElement)
          .get('body[und][0][summary]'),
        // Moved into the overlay as part of the body widget...
        inOverlay: !!ta.closest('.d7-proxy-ui-form-host'),
        // ...not stranded in the hidden region, and not given a box of its own.
        inHiddenRegion: !!ta.closest('[data-d7-hidden]'),
        ownControl: sr.querySelectorAll('textarea[data-machine-name*="[summary]"]').length,
        // Drupal's own toggle came with it.
        toggle: !!host.querySelector('.link-edit-summary'),
      };
    });
    expect(summary.submits).toBe('Existing teaser summary.');
    expect(summary.inOverlay).toBe(true);
    expect(summary.inHiddenRegion).toBe(false);
    expect(summary.ownControl).toBe(0);
    expect(summary.toggle).toBe(true);
  });

  test('the summary that is the meta description gets no editor', async ({ page, settings }) => {
    await open(page, settings);
    const summaries = await page.evaluate(() => ({
      // field_summary is the required teaser and the default meta description. A rich
      // editor on it would be wrong: it is plain text with a character budget.
      metaDescription: !!document.querySelector('.cke_editor_edit-summary'),
      second: !!document.querySelector('.cke_editor_edit-summary-alt'),
      instances: Object.keys((window as any).CKEDITOR.instances).sort(),
    }));
    expect(summaries.metaDescription).toBe(false);
    expect(summaries.second).toBe(false);
    expect(summaries.instances).toEqual(['edit-body-und-0-value']);
  });

  test('the body label does not absorb the Edit summary link', async ({ page, settings }) => {
    await open(page, settings);
    // "Body (Edit summary)" is what the live form showed. The parenthetical is a control.
    const labels = await page.evaluate(() => {
      const host = document.querySelector('.d7-proxy-ui-form-host') as HTMLElement;
      const sr = host.shadowRoot!;
      return {
        ourLabels: Array.from(sr.querySelectorAll('label, p, span'))
          .map(el => (el.textContent || '').trim())
          .filter(t => /^body \(edit summary\)$/i.test(t)).length,
        // Drupal's own label keeps its link, because that link still works.
        drupalToggle: !!host.querySelector('label .link-edit-summary'),
      };
    });
    expect(labels.ourLabels).toBe(0);
    expect(labels.drupalToggle).toBe(true);
  });

  test('a relocated field does not show its label twice', async ({ page, settings }) => {
    await open(page, settings);
    // Drupal's own <label> comes along with the widget, so the overlay must not add one.
    const counts = await page.evaluate(() => {
      const host = document.querySelector('.d7-proxy-ui-form-host') as HTMLElement;
      const sr = host.shadowRoot!;
      const ours = (sr.textContent || '').match(/BODY/g)?.length ?? 0;
      // Drupal's label is "Body (Edit summary)" in the DOM — the toggle is part of it.
      const drupals = Array.from(host.querySelectorAll('label'))
        .filter(l => /^Body\b/.test((l.textContent || '').trim())).length;
      return { ours, drupals };
    });
    expect(counts.drupals).toBe(1);
    expect(counts.ours).toBe(0);
  });
});

test.describe('Feature 5: the description is findable and the Titles are distinguishable', () => {
  /**
   * Reported: "description utterly buried, plus multiple different title fields".
   *
   * Both are real. The meta description sat ten fields deep in a collapsed
   * "URL, SEO & Sitemap" block, and a Specialty form carries six fields that render as
   * some form of "Title" — three of them literally the word "Title". Drupal's labels are
   * only unambiguous inside the tabs the overlay removes, so the overlay has to put that
   * context back.
   */
  const open = async (page: import('@playwright/test').Page, settings: (v: Record<string, unknown>) => Promise<void>) => {
    await settings({ nodeEditor: true, combobox: false, htmlExport: false });
    await page.goto(`${HOST}/node/17176/edit`);
    await page.waitForSelector('.d7-proxy-ui-form-host', { timeout: OVERLAY_MOUNT_TIMEOUT });
  };

  const railText = (page: import('@playwright/test').Page) => page.evaluate(() => {
    const sr = (document.querySelector('.d7-proxy-ui-form-host') as HTMLElement).shadowRoot!;
    return (sr.textContent || '').replace(/\s+/g, ' ');
  });

  test('Search & Social leads the rail and is open without being clicked', async ({ page, settings }) => {
    await open(page, settings);

    const state = await page.evaluate(() => {
      const sr = (document.querySelector('.d7-proxy-ui-form-host') as HTMLElement).shadowRoot!;
      const first = sr.querySelector('aside [data-rail-toggle]');
      return {
        firstSection: (first?.firstElementChild?.textContent || '').trim(),
        firstExpanded: first?.getAttribute('aria-expanded'),
      };
    });

    expect(state.firstSection).toBe('Search & Social');
    // Prominence means visible on load, not one click away.
    expect(state.firstExpanded).toBe('true');
  });

  test('the description is reachable without opening anything', async ({ page, settings }) => {
    await open(page, settings);
    const text = await railText(page);
    expect(text).toContain('Search result description');
  });

  test('the description control is genuinely on screen', async ({ page, settings }) => {
    await open(page, settings);
    const box = await page.evaluate(() => {
      const sr = (document.querySelector('.d7-proxy-ui-form-host') as HTMLElement).shadowRoot!;
      const label = Array.from(sr.querySelectorAll('label'))
        .find(l => (l.textContent || '').includes('Search result description'));
      const el = label?.parentElement?.parentElement?.querySelector('textarea, input');
      return el ? (el as HTMLElement).getBoundingClientRect().height > 0 : false;
    });
    expect(box).toBe(true);
  });

  test('no two fields in the rail read the same bare "Title"', async ({ page, settings }) => {
    await open(page, settings);
    await expandAll(page);

    const bare = await page.evaluate(() => {
      const sr = (document.querySelector('.d7-proxy-ui-form-host') as HTMLElement).shadowRoot!;
      return Array.from(sr.querySelectorAll('label'))
        .map(l => (l.textContent || '').trim().toLowerCase())
        .filter(t => t === 'title').length;
    });

    // Drupal's own "Title" labels on the metatag and menu-attribute fields are replaced
    // with what each one actually controls.
    expect(bare).toBe(0);
  });

  test('each title-ish field says which title it is', async ({ page, settings }) => {
    await open(page, settings);
    await expandAll(page);
    const text = await railText(page);

    expect(text).toContain('Search result title');
    expect(text).toContain('Share title (Facebook, LinkedIn)');
    expect(text).toContain('Share title (Twitter/X)');
    expect(text).toContain('Link tooltip');
    // The menu link's own title is already unambiguous, so it keeps Drupal's wording.
    expect(text).toContain('Menu link title');
  });

  /**
   * 'the two Summary boxes are told apart on screen' has moved.
   *
   * It asserted that two colliding "Summary" labels are disambiguated, using
   * field_specialty_summary — a field the captured forms proved does not exist. The same
   * property is now checked in captured-types.spec.ts across all nine real content types
   * ('no two fields in a section show the same label'), which found three genuine
   * duplicates this one never could: the attributes / item_attributes pairs.
   */

  test('a relabelled field still says what Drupal calls it', async ({ page, settings }) => {
    await open(page, settings);
    // Renaming without a trace would strand anyone cross-referencing the Drupal form.
    const tip = await page.evaluate(() => {
      const sr = (document.querySelector('.d7-proxy-ui-form-host') as HTMLElement).shadowRoot!;
      const label = Array.from(sr.querySelectorAll('label'))
        .find(l => (l.textContent || '').includes('Search result description'));
      return label?.getAttribute('title');
    });
    expect(tip).toBe('Drupal calls this "Description"');
  });
});

test.describe('Feature 5: the rail is triaged, and the image is not in it', () => {
  /**
   * Ten stacked rail headers gave Revision the same weight as Topics, and put the teaser
   * image — part of the article, not a setting about it — behind a toggle that renders no
   * `<slot>` while shut. So the widget was not small, it was absent, and "I'm not seeing
   * an option to change the image" was reported twice.
   *
   * Multimedia moved to the writing column, the five occasional sections went behind one
   * disclosure, and Groups folded under Related Content.
   */
  const open = async (page: Page, settings: (v: Record<string, unknown>) => Promise<void>) => {
    await settings({ nodeEditor: true, combobox: false, htmlExport: false });
    await page.goto(`${HOST}/node/add/news`);
    await expect(page.locator(`${UI} input[aria-label="Title"]`)).toBeVisible();
  };

  test('the image widget has a box on load, with nothing clicked', async ({ page, settings }) => {
    await open(page, settings);
    // The whole point of the move. A projected widget in a collapsed section measures
    // zero, so height is the assertion that would have caught the original report.
    const box = await page.evaluate(() => {
      const sr = (document.querySelector('.d7-proxy-ui-form-host') as HTMLElement).shadowRoot!;
      const block = sr.querySelector('[data-left-section="multimedia"]') as HTMLElement | null;
      if (!block) return { found: false };
      const slots = Array.from(block.querySelectorAll('slot'));
      return {
        found: true,
        inAside: !!block.closest('aside'),
        rendered: block.getBoundingClientRect().height > 0,
        slots: slots.length,
        projecting: slots.filter(s => (s as HTMLSlotElement).assignedNodes().length > 0).length,
      };
    });
    expect(box.found).toBe(true);
    expect(box.inAside).toBe(false);
    expect(box.rendered).toBe(true);
    expect(box.projecting).toBeGreaterThan(0);
  });

  /** The rail's panel titles, in order — the title only, not the summary beside it. */
  const topHeaders = (page: Page) => page.evaluate(() => {
    const sr = (document.querySelector('.d7-proxy-ui-form-host') as HTMLElement).shadowRoot!;
    return Array.from(sr.querySelectorAll('aside [data-rail-toggle]'))
      .map(b => (b.firstElementChild?.textContent ?? '').replace(/\s+/g, ' ').trim());
  });

  test('the rail leads with the sections used on most saves', async ({ page, settings }) => {
    await open(page, settings);
    // News carries no menu fields, so its rail is three panels plus More settings.
    expect(await topHeaders(page)).toEqual([
      'Search & Social',
      'Topics',
      'Related Content',
      'More settings',
    ]);
  });

  test('one panel is open at a time', async ({ page, settings }) => {
    await open(page, settings);
    const openPanels = () => page.locator(`${UI} aside [data-rail-toggle][aria-expanded="true"]`);
    await expect(openPanels()).toHaveCount(1);

    await page.locator(`${UI} aside [data-rail-toggle="topics"]`).click();
    await expect(openPanels()).toHaveCount(1);
    await expect(page.locator(`${UI} aside [data-rail-toggle="topics"]`)).toHaveAttribute('aria-expanded', 'true');

    // Clicking the open one closes it, leaving none.
    await page.locator(`${UI} aside [data-rail-toggle="topics"]`).click();
    await expect(openPanels()).toHaveCount(0);
  });

  test('the open panel is remembered for the content type', async ({ page, settings }) => {
    await open(page, settings);
    await page.locator(`${UI} aside [data-rail-toggle="topics"]`).click();
    await expect(page.locator(`${UI} aside [data-rail-toggle="topics"]`)).toHaveAttribute('aria-expanded', 'true');

    await page.reload();
    await expect(page.locator(`${UI} aside [data-rail-toggle="topics"]`)).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator(`${UI} aside [data-rail-toggle="search"]`)).toHaveAttribute('aria-expanded', 'false');
  });

  test('the rail scrolls on its own, never longer than the screen', async ({ page, settings }) => {
    await open(page, settings);
    const rail = await page.evaluate(() => {
      const sr = (document.querySelector('.d7-proxy-ui-form-host') as HTMLElement).shadowRoot!;
      const aside = sr.querySelector('aside') as HTMLElement;
      const style = getComputedStyle(aside);
      return { position: style.position, overflowY: style.overflowY, fits: aside.getBoundingClientRect().height <= window.innerHeight };
    });
    expect(rail).toEqual({ position: 'sticky', overflowY: 'auto', fits: true });
  });

  test('Menu Placement is listed openly, not inside the group', async ({ page, settings }) => {
    await settings({ nodeEditor: true, combobox: false, htmlExport: false });
    // The Page type is where menu placement is actually used, and the only fixture with
    // menu fields — asserting this on News would prove nothing, since News has none.
    await page.goto(`${HOST}/node/add/page`);
    await expect(page.locator(`${UI} input[aria-label="Title"]`)).toBeVisible();

    expect(await topHeaders(page)).toContain('Menu Placement');
    // Its parent picker is the heaviest control in the rail; a disclosure in front of it
    // costs more than it saves.
    await expect(page.locator(`${UI} aside [data-rail-more] [data-rail-panel="menu"]`)).toHaveCount(0);
  });

  test('the occasional settings are named on the collapsed header, then reachable', async ({ page, settings }) => {
    await open(page, settings);
    const more = page.locator(`${UI} aside [data-rail-toggle="__more"]`);

    // Named while shut: a group whose contents are a mystery is worse than a long list.
    await expect(more.locator('[data-panel-summary]')).toContainText('revision');
    await expect(page.locator(`${UI} [data-rail-more]`)).toHaveCount(0);

    await more.click();
    const revealed = page.locator(`${UI} [data-rail-more]`);
    await expect(revealed.locator('[data-rail-group="revision"]')).toBeVisible();
    // URL, SEO & Sitemap is no longer here: it folded into Search & Social.
    await expect(revealed.locator('[data-rail-group="seo"]')).toHaveCount(0);
  });

  test('Groups is drawn under Related Content, not as a section of its own', async ({ page, settings }) => {
    await open(page, settings);
    await openRailSection(page, 'related');
    // Groups is its own disclosure inside Related Content, shut by default.
    const groupsToggle = page.locator(`${UI} aside [data-panel-subgroup="groups"] > button[aria-expanded]`);
    await expect(groupsToggle).toHaveAttribute('aria-expanded', 'false');
    await groupsToggle.click();

    // Asserted on the subgroup element, not on panel text: the Related Content header
    // summarises the group flag, so a text match for "Groups" would pass whether or not
    // a single Groups field was drawn.
    const placement = await page.evaluate(() => {
      const sr = (document.querySelector('.d7-proxy-ui-form-host') as HTMLElement).shadowRoot!;
      const subgroup = sr.querySelector('[data-panel-subgroup="groups"]');
      return {
        exists: !!subgroup,
        insideRelated: subgroup?.closest('[data-rail-panel]')?.getAttribute('data-rail-panel') ?? null,
        // Captioned, not silently mixed in with the entity references.
        captioned: /groups/i.test(subgroup?.querySelector('button')?.textContent ?? ''),
        controls: subgroup?.querySelectorAll('input, select, textarea, slot').length ?? 0,
        ownPanel: !!sr.querySelector('[data-rail-panel="groups"]'),
      };
    });

    expect(placement.exists).toBe(true);
    expect(placement.insideRelated).toBe('related');
    expect(placement.captioned).toBe(true);
    expect(placement.controls).toBeGreaterThan(0);
    expect(placement.ownPanel).toBe(false);
  });

  test('the Groups fields still write through to the native inputs', async ({ page, settings }) => {
    await open(page, settings);
    await openRailSection(page, 'related');
    // Folding is a layout change only; what Drupal receives must be untouched.
    const submitted = await page.evaluate(() =>
      new FormData(document.querySelector('form.node-form') as HTMLFormElement)
        .has('og_group_ref[und][0][default][0][target_id]'));
    expect(submitted).toBe(true);
  });
});

test.describe('Feature 5: a rich editor that loads late is still found', () => {
  /**
   * The actual cause of "the body needs the html editor", reported twice from
   * columbiadoctors.org/node/17176/edit.
   *
   * CKEditor is ASYNCHRONOUS. `CKEDITOR.replace()` registers the instance immediately but
   * then loads config and plugins before firing instanceReady and inserting its container.
   * This content script runs at DOMContentLoaded and sampled the DOM once, so it found no
   * container, decided the body had no editor, and rendered a plain textarea full of HTML
   * tags — under a note reading "This field has no rich text editor in Drupal".
   *
   * Whether a field has an editor decides three things together, which is why one wrong
   * answer produced three symptoms: the body is relocated rather than reimplemented, its
   * Edit-summary folds into it instead of becoming a separate box, and the plain-text note
   * is shown or not.
   *
   * Every other fixture attaches CKEditor synchronously from an inline script, so the
   * entire suite passed while the live site failed. This one attaches after 600ms.
   */
  const open = async (page: Page, settings: (v: Record<string, unknown>) => Promise<void>) => {
    await settings({ nodeEditor: true, combobox: false, htmlExport: false });
    await page.goto(`${HOST}/node/17177/edit`);
    await page.waitForSelector('.d7-proxy-ui-form-host', { timeout: 20000 });
  };

  test('the fixture really does attach late, or this proves nothing', async ({ page }) => {
    // Guards the guard: if the fixture ever becomes synchronous, the tests below would
    // pass for the wrong reason and the regression could return unnoticed.
    await page.goto(`${HOST}/node/17177/edit`);
    const atLoad = await page.evaluate(() => ({
      deferred: !!(window as any).CKEDITOR?.__deferred,
      containers: document.querySelectorAll('.cke').length,
    }));
    expect(atLoad.deferred).toBe(true);
    expect(atLoad.containers).toBe(0);
  });

  test('the body gets the real editor, not a plain textarea', async ({ page, settings }) => {
    await open(page, settings);
    const state = await page.evaluate(() => {
      const cke = document.querySelector('.cke_editor_edit-body-und-0-value') as HTMLElement | null;
      const ta = document.getElementById('edit-body-und-0-value') as HTMLTextAreaElement;
      return {
        editor: !!cke,
        inOverlay: !!cke?.closest('.d7-proxy-ui-form-host'),
        toolbar: cke?.querySelectorAll('.cke_button').length ?? 0,
        sourceVisible: ta.getBoundingClientRect().height > 0,
      };
    });
    expect(state.editor).toBe(true);
    expect(state.inOverlay).toBe(true);
    expect(state.toolbar).toBeGreaterThan(0);
    expect(state.sourceVisible).toBe(false);
  });

  test('the "no rich text editor" note is not shown for the body', async ({ page, settings }) => {
    await open(page, settings);
    // This note is correct for a genuinely plain field and wrong here. It is the exact
    // string that appeared under the body on the live form.
    const text = await page.evaluate(() => {
      const sr = (document.querySelector('.d7-proxy-ui-form-host') as HTMLElement).shadowRoot!;
      return (sr.textContent || '').replace(/\s+/g, ' ');
    });
    expect(text).not.toContain('no rich text editor in Drupal');
  });

  test('the Edit-summary still folds into the body', async ({ page, settings }) => {
    await open(page, settings);
    // The fold requires the body to be rich, so a late editor previously left a third
    // summary box on the form. Same root cause, different symptom.
    //
    // Asserted as the exact SET of summary labels, not by searching for "Body summary":
    // which one claims the summary role depends on DOM order, so that string is not
    // guaranteed to appear even when the bug is present. Without the fix the folded
    // Edit-summary shows up as an extra entry — verified by disabling the wait.
    const summary = await page.evaluate(() => {
      const sr = (document.querySelector('.d7-proxy-ui-form-host') as HTMLElement).shadowRoot!;
      return {
        // The rail header's "Uses the summary" is a status line, not a summary field.
        labels: Array.from(sr.querySelectorAll('label, p, span'))
          .filter(el => !el.closest('[data-panel-summary]'))
          .map(el => (el.textContent || '').trim())
          .filter(t => /summary$/i.test(t) && t.length < 40),
        stillSubmits: new FormData(document.querySelector('form[id$="-node-form"]') as HTMLFormElement)
          .get('body[und][0][summary]'),
      };
    });
    expect(summary.labels).toEqual(['Summary']);
    // Folded from the overlay, still submitted by the form.
    expect(summary.stillSubmits).toBe('Existing teaser summary.');
  });
});


test.describe('Feature 3: a menu too large to render gets search, not a worse table', () => {
  /**
   * The verdict from testing the real main menu: the tree manager showed 9 rows out of
   * 3,000+, was slower than Drupal's own page, and its one useful feature — the filter —
   * could only search those 9. Expanding subtrees on demand did not rescue it, because
   * Drupal already does that and does it faster.
   *
   * So on a menu Drupal loads on demand, its table is LEFT ALONE, and the thing Drupal has
   * never had is added above it: search across the whole menu. The index comes from the
   * menu's parent-link select, which Drupal builds from the full tree whatever BigMenu does
   * to the table — one request, not one per subtree.
   */
  const MENU = `${HOST}/admin/structure/menu/manage/main-menu-collapsed`;

  const open = async (page: Page, settings: (v: Record<string, unknown>) => Promise<void>) => {
    await settings({ menuTree: true, combobox: false, htmlExport: false, nodeEditor: false });
    await page.goto(MENU);
    await expect(page.locator(`${UI} input[aria-label="Search this menu"]`)).toBeVisible();
  };

  test('Drupal\'s own table is left in place, not replaced', async ({ page, settings }) => {
    await open(page, settings);
    // The whole correction. Hiding it made the page slower and less capable.
    const native = await page.evaluate(() => {
      const table = document.querySelector('table#menu-overview') as HTMLElement;
      return { present: !!table, visible: table.getBoundingClientRect().height > 0 };
    });
    expect(native).toEqual({ present: true, visible: true });
    // And no tree manager over the top of it.
    await expect(page.locator(`${UI} input[placeholder="Filter menu items"]`)).toHaveCount(0);
  });

  test('the index is built from the parent select in one request', async ({ page, settings }) => {
    const fetched: string[] = [];
    page.on('request', r => {
      if (/\/admin\/structure\/menu\/manage\/[^/]+\/add/.test(r.url())) fetched.push(r.url());
      // The thing being avoided: one request per subtree.
      if (/bigmenu-customize/.test(r.url())) fetched.push(r.url());
    });

    await open(page, settings);
    await expect(page.locator(`${UI} >> text=/233 items/`)).toBeVisible();

    expect(fetched.filter(u => /bigmenu-customize/.test(u))).toEqual([]);
    expect(fetched.filter(u => /\/add/.test(u))).toHaveLength(1);
  });

  test('an item Drupal never rendered is findable', async ({ page, settings }) => {
    await open(page, settings);
    // "Substance Use Disorders" is three levels deep under Specialties › Psychiatry, and is
    // not in the table at all — it is exactly what could not be found before.
    await page.fill(`${UI} input[aria-label="Search this menu"]`, 'substance');

    const result = page.locator(`${UI} [data-menu-search-results] a`).first();
    await expect(result).toContainText('Substance Use Disorders');
    // The path, because a bare title is not enough to know which item this is.
    await expect(result).toContainText('Specialties');
    await expect(result).toContainText('Psychiatry & Psychology');
    await expect(result).toHaveAttribute('href', '/admin/structure/menu/item/208/edit');
  });

  test('the ancestor path separates two items with the same title', async ({ page, settings }) => {
    await open(page, settings);
    // Two "Surgery" items, under Cardiology and under Dermatology. Title alone cannot tell
    // them apart, which is the reason the index carries ancestors at all.
    await page.fill(`${UI} input[aria-label="Search this menu"]`, 'dermatology surgery');
    const results = page.locator(`${UI} [data-menu-search-results] a`);
    await expect(results).toHaveCount(1);
    await expect(results.first()).toHaveAttribute('href', '/admin/structure/menu/item/206/edit');
  });

  test('a broad query is capped, and says how many it is hiding', async ({ page, settings }) => {
    await open(page, settings);
    await page.fill(`${UI} input[aria-label="Search this menu"]`, 'clinic');
    // 220 match; rendering all of them would freeze the page, and claiming 50 matched would
    // misrepresent the menu.
    await expect(page.locator(`${UI} >> text=/Showing 50 of 220 matches/`)).toBeVisible();
    await expect(page.locator(`${UI} [data-menu-search-results] a`)).toHaveCount(50);
  });

  test('an empty query lists nothing rather than everything', async ({ page, settings }) => {
    await open(page, settings);
    await expect(page.locator(`${UI} [data-menu-search-results]`)).toHaveCount(0);
    await page.fill(`${UI} input[aria-label="Search this menu"]`, 'clinic');
    await expect(page.locator(`${UI} [data-menu-search-results]`)).toBeVisible();
    await page.fill(`${UI} input[aria-label="Search this menu"]`, '   ');
    await expect(page.locator(`${UI} [data-menu-search-results] a`)).toHaveCount(0);
  });

  test('a query matching nothing says so, naming the menu', async ({ page, settings }) => {
    await open(page, settings);
    await page.fill(`${UI} input[aria-label="Search this menu"]`, 'zzzznotathing');
    await expect(page.locator(`${UI} >> text=/Nothing in main-menu-collapsed matches/`)).toBeVisible();
  });

  test('the index is cached, so a second visit costs no request', async ({ page, settings }) => {
    await open(page, settings);
    await expect(page.locator(`${UI} >> text=/233 items/`)).toBeVisible();

    const fetched: string[] = [];
    page.on('request', r => {
      if (/\/admin\/structure\/menu\/manage\/[^/]+\/add/.test(r.url())) fetched.push(r.url());
    });
    await page.goto(MENU);
    await expect(page.locator(`${UI} >> text=/233 items/`)).toBeVisible();
    // Stale is acceptable and shown; a request on every page load is not.
    expect(fetched).toEqual([]);
  });

  test('rows show their real titles, not the drag handle', async ({ page, settings }) => {
    /**
     * Kept from the earlier work because it is a real parser bug, still exercised through
     * the tree manager on menus small enough to render whole.
     *
     * Core's tabledrag inserts <a class="tabledrag-handle" href="#"> as the FIRST anchor in
     * a row's first cell, and the parser used `td:nth-child(1) a` — so every row on the live
     * site read "Untitled" pointing at "#". No fixture had a handle, so the whole suite
     * agreed with the parser. They all have one now.
     */
    await settings({ menuTree: true, combobox: false, htmlExport: false, nodeEditor: false });
    await page.goto(`${HOST}/admin/structure/menu/manage/main-menu`);
    await expect(page.locator(`${UI} input[placeholder="Filter menu items"]`)).toBeVisible();

    const text = await page.evaluate(() => {
      const el = document.querySelector('.d7-proxy-ui-container') as HTMLElement;
      return ((el.shadowRoot ?? el).textContent || '');
    });
    expect(text).not.toContain('Untitled');
    expect(text).toContain('About Us');
  });

  test('a menu small enough to render whole still gets the tree manager', async ({ page, settings }) => {
    await settings({ menuTree: true, combobox: false, htmlExport: false, nodeEditor: false });
    await page.goto(`${HOST}/admin/structure/menu/manage/main-menu`);
    // Where the manager genuinely beats the native table, it is still used, and there the
    // filter works because every row is present.
    await expect(page.locator(`${UI} input[placeholder="Filter menu items"]`)).toBeVisible();
    const native = await page.evaluate(() =>
      (document.querySelector('table#menu-overview') as HTMLElement).style.display);
    expect(native).toBe('none');
  });
});


test.describe('Feature 5: the media browser round trip, end to end', () => {
  /**
   * The gap this closes: selection was only ever verified by calling
   * simulateMediaSelect() straight from the test, which is the LAST step of the flow. The
   * launcher click, the dialog, the iframe and the callback into the opener were never
   * exercised — so nothing proved the launcher still worked after the overlay relocated it
   * into a shadow host's light DOM, or that the dialog was painted on top of the overlay
   * rather than behind it.
   *
   * The fixture now models Drupal's actual path: launcher → Drupal.media.popups.mediaBrowser
   * → a dialog on document.body holding an iframe at /media/browser → the iframe calls
   * Drupal.media.browser.select in the opener → ajax replaces the widget wrapper.
   */
  const open = async (page: Page, settings: (v: Record<string, unknown>) => Promise<void>) => {
    await settings({ nodeEditor: true, combobox: false, htmlExport: false });
    await page.goto(`${HOST}/node/add/news-media`);
    await expect(page.locator(`${UI} input[aria-label="Title"]`)).toBeVisible();
    await expect(page.locator(`${UI} [data-left-section="multimedia"]`)).toBeVisible();
  };

  /** The relocated launcher, which lives in the host's light DOM, not the shadow root. */
  const launcher = (page: Page) =>
    page.locator('.d7-proxy-ui-form-host a.launcher[data-field="teaser"]');

  const pickFromLibrary = async (page: Page, filename: string) => {
    const frame = page.frameLocator('#media-browser-frame');
    await frame.locator(`.media-item:has-text("${filename}")`).click();
  };

  test('the relocated launcher still opens the browser', async ({ page, settings }) => {
    await open(page, settings);
    // Drupal bound this handler at page load, on the element it rendered. The overlay then
    // moved that element — a moved node keeps its listeners, and this is the assertion that
    // would fail if the widget were ever rebuilt instead of relocated.
    await launcher(page).click();
    await expect(page.locator('#media-browser-dialog')).toBeVisible();
    await expect(page.locator('#media-browser-frame')).toHaveAttribute(
      'src', '/media/browser?field=teaser'
    );
  });

  test('the dialog is on top of the overlay, not behind it', async ({ page, settings }) => {
    await open(page, settings);
    await launcher(page).click();

    /**
     * jQuery UI appends its dialog to document.body, outside the overlay's host, so which
     * one paints on top is a question about stacking rather than nesting. A dialog behind
     * the overlay is unusable and would look exactly like the browser failing to open.
     */
    const onTop = await page.evaluate(() => {
      const dialog = document.getElementById('media-browser-dialog') as HTMLElement;
      const box = dialog.getBoundingClientRect();
      const hit = document.elementFromPoint(box.left + box.width / 2, box.top + 8);
      return {
        dialogVisible: box.width > 0 && box.height > 0,
        // The topmost element at the dialog's own position must belong to the dialog.
        hitInsideDialog: !!hit && dialog.contains(hit),
      };
    });
    expect(onTop).toEqual({ dialogVisible: true, hitInsideDialog: true });
  });

  test('choosing a file in the iframe reaches the form and the overlay', async ({ page, settings }) => {
    await open(page, settings);
    await launcher(page).click();
    await pickFromLibrary(page, 'campus-quad.jpg');

    // The dialog closes and the widget comes back with the file attached.
    await expect(page.locator('#media-browser-dialog')).toHaveCount(0);
    await expect(page.locator('.d7-proxy-ui-form-host .preview-teaser')).toBeVisible();

    const state = await page.evaluate(() => {
      const preview = document.querySelector('.preview-teaser') as HTMLElement;
      const form = document.querySelector('form[id$="-node-form"]') as HTMLFormElement;
      return {
        // Rendered in the overlay, not stranded in the hidden original form.
        inOverlay: !!preview.closest('.d7-proxy-ui-form-host'),
        inHiddenRegion: !!preview.closest('[data-d7-hidden]'),
        // Drupal replaces the wrapper wholesale, so the carrier is what keeps it projected.
        stillSlotted: !!preview.closest('[slot]'),
        rendered: preview.getBoundingClientRect().height > 0,
        filename: preview.querySelector('.filename')?.textContent,
        fid: new FormData(form).get('field_image_teaser[und][0][fid]'),
      };
    });

    expect(state.inOverlay).toBe(true);
    expect(state.inHiddenRegion).toBe(false);
    expect(state.stillSlotted).toBe(true);
    expect(state.rendered).toBe(true);
    expect(state.filename).toBe('campus-quad.jpg');
    expect(state.fid).toBe('9911');
  });

  test('an image can be changed: remove, then pick another', async ({ page, settings }) => {
    await open(page, settings);
    await launcher(page).click();
    await pickFromLibrary(page, 'campus-quad.jpg');
    await expect(page.locator('.d7-proxy-ui-form-host .preview-teaser')).toBeVisible();

    /**
     * The real flow, and the one that was reported broken: a POPULATED media widget has no
     * Browse launcher, only Remove. So changing an image means removing first, and every
     * step after that runs against markup Drupal has already replaced once — the launcher
     * clicked at the end is a DIFFERENT element from the one the overlay originally moved.
     */
    await page.locator('.d7-proxy-ui-form-host .preview-teaser a.remove').click();
    await expect(page.locator('.d7-proxy-ui-form-host .preview-teaser')).toHaveCount(0);

    // The launcher is back, still inside the overlay rather than stranded in the hidden form.
    await expect(launcher(page)).toBeVisible();
    await launcher(page).click();
    await pickFromLibrary(page, 'atrium.png');

    await expect(page.locator('.d7-proxy-ui-form-host .filename')).toHaveText('atrium.png');

    const submitted = await page.evaluate(() => {
      const form = document.querySelector('form[id$="-node-form"]') as HTMLFormElement;
      return {
        fid: new FormData(form).get('field_image_teaser[und][0][fid]'),
        // A leftover copy from the first selection would override this on the server.
        copies: form.querySelectorAll('input[name="field_image_teaser[und][0][fid]"]').length,
        previews: document.querySelectorAll('.preview-teaser').length,
      };
    });
    expect(submitted).toEqual({ fid: '9913', copies: 1, previews: 1 });
  });

  test('a removed image is really cleared, not just hidden', async ({ page, settings }) => {
    await open(page, settings);
    await launcher(page).click();
    await pickFromLibrary(page, 'campus-quad.jpg');
    await expect(page.locator('.d7-proxy-ui-form-host .preview-teaser')).toBeVisible();

    await page.locator('.d7-proxy-ui-form-host .preview-teaser a.remove').click();
    await expect(page.locator('.d7-proxy-ui-form-host .preview-teaser')).toHaveCount(0);

    // Saving after a remove must not resubmit the old fid.
    const fid = await page.evaluate(() =>
      new FormData(document.querySelector('form[id$="-node-form"]') as HTMLFormElement)
        .get('field_image_teaser[und][0][fid]'));
    expect(fid).toBe('0');
  });

  test('the second field is untouched by the first field\'s selection', async ({ page, settings }) => {
    await open(page, settings);
    await launcher(page).click();
    await pickFromLibrary(page, 'lab-bench.jpg');
    await expect(page.locator('.d7-proxy-ui-form-host .preview-teaser')).toBeVisible();

    // Two media fields share a name shape and an ajax-wrapper convention; writing the
    // wrong one would be invisible until publication.
    const hero = await page.evaluate(() => {
      const form = document.querySelector('form[id$="-node-form"]') as HTMLFormElement;
      return {
        heroFid: new FormData(form).get('field_image_hero[und][0][fid]'),
        heroPreview: document.querySelectorAll('.preview-hero').length,
        heroStillSlotted: !!document
          .querySelector('input[name="field_image_hero[und][0][fid]"]')
          ?.closest('[slot]'),
      };
    });
    expect(hero).toEqual({ heroFid: '0', heroPreview: 0, heroStillSlotted: true });
  });

  test('the browser can be opened from the second field too', async ({ page, settings }) => {
    await open(page, settings);
    await page.locator('.d7-proxy-ui-form-host a.launcher[data-field="hero"]').click();
    await expect(page.locator('#media-browser-frame')).toHaveAttribute(
      'src', '/media/browser?field=hero'
    );
    await pickFromLibrary(page, 'atrium.png');
    await expect(page.locator('.d7-proxy-ui-form-host .preview-hero')).toBeVisible();
  });

  test('the iframe found its opener, so the callback path is real', async ({ page, settings }) => {
    await open(page, settings);
    await launcher(page).click();
    await pickFromLibrary(page, 'campus-quad.jpg');

    // The browser marks the document when the opener's API is missing. Without this, a test
    // could pass on a fixture that silently never called back at all.
    const missing = await page.evaluate(() => {
      const frame = document.getElementById('media-browser-frame') as HTMLIFrameElement | null;
      return frame?.contentDocument?.body?.getAttribute('data-callback-missing') ?? null;
    });
    expect(missing).toBeNull();
  });
});

test.describe('the update notifier', () => {
  /**
   * The service worker checks on install, which fires when the test context loads the
   * extension. That real check writes updateState — and overwrote a seeded value, so the
   * first version of these tests read the worker's verdict instead of the fixture's.
   * (It also proved the notifier works against the live file: it fetched, compared, and
   * correctly reported itself current.)
   *
   * So wait for the worker to have written once, THEN seed. Offline the worker still
   * writes — a failed fetch yields "not available" rather than nothing — so this does not
   * hang without a network.
   */
  const seedAfterWorkerCheck = async (
    page: Page,
    extensionId: string,
    state: unknown,
  ) => {
    await page.goto(`chrome-extension://${extensionId}/index.html`);
    await expect.poll(async () => page.evaluate(async () => {
      const r = await new Promise<Record<string, unknown>>(
        res => chrome.storage.local.get({ updateState: null }, res));
      return r.updateState !== null;
    }), { timeout: UPDATE_CHECK_TIMEOUT }).toBe(true);

    await page.evaluate(
      v => new Promise<void>(res => chrome.storage.local.set({ updateState: v }, () => res())),
      state,
    );
    await page.reload();
  };

  /**
   * The half the user actually sees.
   *
   * Chrome cannot auto-update a Load-unpacked extension, so this banner IS the feature —
   * if it does not render, the extension is silently stale forever, which is the exact
   * condition it exists to prevent. The service worker's own check needs the network, so
   * these seed the state it would have written and exercise the rendering.
   */
  test('the popup names the new version and how to install it', async ({ page, extensionId }) => {
    await seedAfterWorkerCheck(page, extensionId, {
      available: true,
      current: '0.2.0',
      latest: '0.9.9',
      notes: 'Publish now really publishes.',
      download: 'https://github.com/example/releases/download/v0.9.9/ext.zip',
      // What evaluateUpdate now writes alongside the zip. Seeded explicitly, because
      // this test is about the banner and not about the evaluator.
      storeUrl: 'https://chromewebstore.google.com/detail/ebooneiidohdlmcddhnlnnolhjehpcec',
      checkedAt: 1788000000000,
    });

    const banner = page.locator('[data-update-banner]');
    await expect(banner).toBeVisible();
    await expect(banner).toContainText('0.9.9');
    await expect(banner).toContainText('You have 0.2.0');
    await expect(banner).toContainText('Publish now really publishes.');

    /**
     * The store link leads, and the zip is demoted to a fallback.
     *
     * This banner can now only reach a HAND-LOADED copy — a store install does not
     * check at all — so the useful instruction is "stop hand-loading it", not "here is
     * another zip". The zip is what produced a card that looked installed and did
     * nothing, twice, by being the wrong folder.
     */
    const storeLink = banner.locator('a[href*="chromewebstore.google.com"]');
    await expect(storeLink).toHaveAttribute('href', /ebooneiidohdlmcddhnlnnolhjehpcec/);
    await expect(storeLink).toHaveAttribute('rel', /noopener/);
    await expect(banner).toContainText('Remove the unpacked copy');

    // Still offered, because someone mid-migration may need it.
    const zipLink = banner.locator('a[href$="ext.zip"]');
    await expect(zipLink).toHaveAttribute('rel', /noopener/);
  });

  test('a seeded state with no store link still renders, without an empty anchor', async ({ page, extensionId }) => {
    /**
     * State written by an older build has no storeUrl. The banner must degrade to the
     * zip rather than render a link to nowhere — a state object outlives an extension
     * update, so this is the shape that actually exists in the wild after upgrading.
     */
    await seedAfterWorkerCheck(page, extensionId, {
      available: true, current: '0.2.0', latest: '0.9.9',
      download: 'https://github.com/example/releases/download/v0.9.9/ext.zip',
      checkedAt: 1788000000000,
    });

    const banner = page.locator('[data-update-banner]');
    await expect(banner).toBeVisible();
    await expect(banner.locator('a[href*="chromewebstore.google.com"]')).toHaveCount(0);
    await expect(banner.locator('a[href$="ext.zip"]')).toHaveCount(1);
  });

  test('no banner when the running build is current', async ({ page, extensionId }) => {
    // A permanent "you are up to date" row trains people to ignore this area, which is
    // how the real notice would then get missed.
    await seedAfterWorkerCheck(page, extensionId,
      { available: false, current: '0.2.0', checkedAt: 1788000000000 });

    await expect(page.locator('[data-update-banner]')).toHaveCount(0);
    // The footer still answers "what am I running?".
    await expect(page.locator('text=/^v0\\.2\\.0/')).toBeVisible();
  });

  test('the popup survives never having checked', async ({ page, extensionId }) => {
    // First run: the worker fires on browser start, so the popup can open before any
    // check has happened. It must not render a broken banner or crash.
    await seedAfterWorkerCheck(page, extensionId, null);

    await expect(page.locator('[data-update-banner]')).toHaveCount(0);
    await expect(page.locator('text=Check for updates')).toBeVisible();
  });
});


test.describe('capturing a real form as a fixture', () => {
  /**
   * The wiring, not the scrubbing.
   *
   * captureFixture's rules are covered in tests/capture-fixture.spec.ts. What this checks
   * is that the content script actually answers the popup's request on a real page with
   * the extension loaded — the path that turns "hand-authored fixture" into "captured
   * fixture", and the reason every bug this project has had was invisible until someone
   * hit it in production.
   */
  test('the content script returns a scrubbed, usable fixture', async ({ page, context, extensionId }) => {
    await page.goto(`${HOST}/node/add/page`);
    await expect(page.locator('#edit-title')).toBeVisible();

    // Ask exactly as the popup does, from an extension page.
    const asker = await context.newPage();
    await asker.goto(`chrome-extension://${extensionId}/index.html`);
    const result = await asker.evaluate(async () => {
      const tabs = await chrome.tabs.query({});
      const target = tabs.find(t => (t.url ?? '').includes('/node/add/page'));
      if (!target?.id) return { error: 'no target tab' };
      return new Promise(resolve => {
        chrome.tabs.sendMessage(target.id!, { type: 'captureFixture' }, r =>
          resolve(r ?? { error: chrome.runtime.lastError?.message ?? 'no response' }));
      });
    }) as { html?: string; report?: Record<string, unknown>; error?: string };
    await asker.close();

    expect(result.error).toBeUndefined();
    const html = result.html!;

    // Scrubbed: the security fields are gone as elements.
    expect(html).not.toContain('name="form_token"');
    expect(html).not.toContain('name="form_build_id"');

    // Usable: the structure the tests read survives, and it is a standalone document.
    expect(html.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(html).toContain('node-type-page');
    expect(html).toContain('name="title"');
    expect(html).toContain('name="menu[parent]"');
    expect(html).toContain('/node/add/page');

    // And it says what it stripped, so a human can review before committing.
    expect(html).toContain('Removed:');
    expect(result.report!.removedFields).toContain('form_token');
  });

  test('the popup offers the capture action', async ({ page, extensionId }) => {
    /*
      Minimal on purpose. The scrubbing is covered by unit tests and the content-script
      answer by the test above; what is NOT covered anywhere is the popup's clipboard
      write, which needs the popup's own focus and gesture and is verified by hand. This
      at least fails if the button disappears.
    */
    await page.goto(`chrome-extension://${extensionId}/index.html`);
    await expect(page.locator('text=Copy this form as a test fixture')).toBeVisible();
  });
});

test.describe('D7 Studio: List filter fields and batch profile add', () => {
  /**
   * captured/list-populated.html is a real capture of vagelos.columbia.edu/node/23110/edit
   * — a List whose Type and Display are already chosen, so the AJAX-rendered Filtered
   * Profiles / Individual Profiles widgets are present. Served at that same origin,
   * because the profile autocomplete callback baked into the capture points there —
   * probeReference refuses a cross-origin lookup, same as it would refuse to follow one
   * on a real site.
   */
  const VAGELOS = 'https://www.vagelos.columbia.edu';

  /**
   * The container's id (a fresh crypto.randomUUID() per mount) is a more reliable
   * handle than filtering `.d7-proxy-ui-container` by text: this page injects several —
   * one per multi-select, one for the batch adder — and `hasText` piercing every one of
   * their shadow roots at once found controls belonging to OTHER widgets entirely.
   * Locating by direct DOM adjacency (the container is inserted as the target's
   * `previousElementSibling`) sidesteps that.
   */
  async function containerBefore(page: Page, targetSelector: string) {
    const id = await page.waitForFunction((sel) => {
      const target = document.querySelector(sel);
      const container = target?.previousElementSibling as HTMLElement | null;
      return container?.className.includes('d7-proxy-ui-container') ? container.id : null;
    }, targetSelector, { timeout: OVERLAY_MOUNT_TIMEOUT }).then(h => h.jsonValue());
    return page.locator(`#${id}`);
  }

  test('a multi-select filter is replaced by a searchable checklist, and the native select still holds the value', async ({ page }) => {
    await page.goto(`${VAGELOS}/node/23110/edit`);

    const nativeSelect = page.locator('#edit-field-generic-paragraphs-single-und-0-field-cups-specialties-raw-und');
    await expect(nativeSelect).toBeHidden({ timeout: OVERLAY_MOUNT_TIMEOUT });

    const checklist = await containerBefore(
      page, '#edit-field-generic-paragraphs-single-und-0-field-cups-specialties-raw-und'
    );
    await expect(checklist).toBeVisible();

    const search = checklist.locator('input[type="text"]');
    await search.fill('Addiction');
    await expect(checklist.locator('text=Addiction Medicine (Substance Use Disorder)')).toBeVisible();
    await expect(checklist.locator('text=ABIM Board Certified Internal Medicine')).toHaveCount(0);

    await checklist.locator('label', { hasText: 'Addiction Medicine (Substance Use Disorder)' }).click();

    // The checkbox writes straight to the real, hidden native select — nothing about
    // what Drupal submits changed, only how it is presented.
    const selected = await nativeSelect.evaluate((el: HTMLSelectElement) =>
      Array.from(el.selectedOptions).map(o => o.text.trim()));
    expect(selected).toContain('Addiction Medicine (Substance Use Disorder)');
  });

  test('adding several profiles at once: a match gets a row, a miss is reported and adds nothing', async ({ page, context }) => {
    // Single `*` in a Playwright route glob does not cross `/` — and the real callback
    // path has several between "entityreference" and "cola_cups_profiles". `**` does.
    await context.route('**vagelos.columbia.edu/index.php**cola_cups_profiles**', route => {
      const url = route.request().url();
      const body = /Jane(%20|\+)Smith/.test(url)
        ? { 'Jane Smith (9001)': 'Jane Smith' }
        : {};
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    });

    await page.goto(`${VAGELOS}/node/23110/edit`);

    /**
     * captureFixture strips every <script>, so this page carries none of Drupal's own
     * JS — no jQuery, no Drupal.ajax to intercept the "Add another item" submit. Left
     * alone, clicking it is a genuine, unhandled form submission that navigates the
     * page away and destroys everything this test is trying to observe.
     *
     * clone-paragraphs.spec.ts hits the identical gap for the Paragraphs add-more cycle
     * and stubs it the same way: intercept the click, clone the last row into the next
     * delta. Real Drupal answers with a server round trip; this answers with the DOM
     * mutation addAnotherRow is actually waiting on, so the code under test — the
     * component, the probe, addAnotherRow's own wait — runs for real.
     */
    const ROW_SELECTOR = '[name*="[field_cola_cups_profiles][und]"][name$="[target_id]"]';
    await page.evaluate(() => {
      const button = document.querySelector<HTMLInputElement>(
        'input[name="field_generic_paragraphs_single_und_0_field_cola_cups_profiles_add_more"]'
      );
      const tbody = document.getElementById('field-cola-cups-profiles-values')?.querySelector('tbody');
      if (!button || !tbody) return;
      // Drupal 7 binds a button's AJAX to MOUSEDOWN and swallows the click ('prevent: click').
      button.addEventListener('click', event => event.preventDefault());
      button.addEventListener('mousedown', event => {
        event.preventDefault();
        setTimeout(() => {
          const rows = Array.from(tbody.querySelectorAll<HTMLElement>('tr'));
          const last = rows[rows.length - 1];
          const nextDelta = rows.length; // rows start at delta 0
          const row = last.cloneNode(true) as HTMLElement;
          row.querySelectorAll('[name], [id]').forEach(el => {
            el.setAttribute('name', (el.getAttribute('name') ?? '')
              .replace(/\[field_cola_cups_profiles\]\[und\]\[\d+\]/, `[field_cola_cups_profiles][und][${nextDelta}]`));
            el.setAttribute('id', (el.getAttribute('id') ?? '')
              .replace(/field-cola-cups-profiles-und-\d+-/, `field-cola-cups-profiles-und-${nextDelta}-`));
            // The autocomplete callback hint (`*-target-id-autocomplete`) is a structural
            // address, the same for every row — Drupal renders it fresh on a real AJAX
            // response, so a stub clone must carry it over rather than blank it. Blanking
            // it here made autocompletePathFor find an empty value and report the row
            // "could not check" instead of running the probe this test is exercising.
            const isAutocompleteHint = (el.getAttribute('id') ?? '').endsWith('-autocomplete');
            if (el.tagName === 'INPUT' && !isAutocompleteHint) (el as HTMLInputElement).value = '';
          });
          tbody.appendChild(row);
        }, 50);
      });
    });

    const adder = await containerBefore(
      page, '#edit-field-generic-paragraphs-single-und-0-field-cola-cups-profiles'
    );
    await expect(adder).toBeVisible({ timeout: OVERLAY_MOUNT_TIMEOUT });

    const rowsBefore = await page.locator(ROW_SELECTOR).count();

    await adder.locator('textarea').fill('Jane Smith\nNobody Real');
    await adder.locator('button', { hasText: 'Add all' }).click();

    await expect(adder.locator('text=Added')).toBeVisible({ timeout: OVERLAY_MOUNT_TIMEOUT });
    // Sequential, not parallel — every add-more is a server round trip that rebuilds
    // the table, so this second row's probe only starts once the first has finished.
    await expect(adder.locator('text=No match on this site')).toBeVisible({ timeout: OVERLAY_MOUNT_TIMEOUT });

    // Exactly one new row — the miss must not have added one it then left blank.
    expect(await page.locator(ROW_SELECTOR).count()).toBe(rowsBefore + 1);

    // Playwright's own $$eval — runs the callback against matched elements inside the
    // browser page, not a JS eval() of untrusted input.
    const inputValues = await page.$$eval(
      ROW_SELECTOR,
      (els: HTMLInputElement[]) => els.map(el => el.value)
    );
    expect(inputValues).toContain('Jane Smith (9001)');
  });
});

test.describe('D7 Studio: the Two-Pane Editor discovers List\'s AJAX-dependent fields, not just the ones present at first load', () => {
  /**
   * Reported directly: choosing a List Type left Display showing no options and no
   * field to add a profile. Root cause was that the editor reads discoverSchema() ONCE,
   * before Drupal's own dependent-select AJAX has run — List Type decides what Display
   * offers, and Display in turn decides whether the filter/profile fields exist at all.
   *
   * This simulates that AJAX arriving, using the REAL markup Drupal actually sent —
   * extracted from captured/list-populated.html, not invented — rather than a fixture
   * that already has everything present, which is what every other List test uses and
   * is exactly why this gap went unnoticed.
   */
  const VAGELOS = 'https://www.vagelos.columbia.edu';
  const REAL = fs.readFileSync(path.join(FIXTURES, 'captured/list-populated.html'), 'utf8');

  /** Finds the matching closing `</div>` for the div opened at `marker`, by counting. */
  function extractDiv(html: string, marker: string): { start: number; end: number; text: string } {
    const start = html.indexOf(marker);
    if (start === -1) throw new Error(`marker not found: ${marker}`);
    let pos = html.indexOf('>', start) + 1;
    let depth = 1;
    while (depth > 0) {
      const nextOpen = html.indexOf('<div', pos);
      const nextClose = html.indexOf('</div>', pos);
      if (nextClose === -1) throw new Error('no matching closing div');
      if (nextOpen !== -1 && nextOpen < nextClose) { depth++; pos = nextOpen + 4; }
      else { depth--; pos = nextClose + 6; }
    }
    return { start, end: pos, text: html.slice(start, pos) };
  }

  /**
   * The carrier `injectInsideForm`/`relocateWidget` wrapped around the profiles widget
   * on an earlier, buggy capture (see the fixture's header) — its OWN content is the
   * real "Filtered Profiles" + "Individual Profiles" markup Drupal renders, unrelated
   * to the bug that wrapper shape came from. Stripped out here to build the "before"
   * page, and its inner content re-used as the "AJAX response" the test injects back.
   */
  const PROFILES_CARRIER_MARKER =
    '<div slot="field-field-generic-paragraphs-single-und--0--field-cola-cups-profiles--und--0--target-id-" class="d7-relocated-widget">';
  const carrier = extractDiv(REAL, PROFILES_CARRIER_MARKER);
  const innerStart = carrier.text.indexOf('>') + 1;
  const FILTERS_AND_PROFILES_HTML = carrier.text.slice(innerStart, carrier.text.length - '</div>'.length);

  const AFTER_DISPLAY_SELECT =
    '<select id="edit-field-list-display-und" name="field_list_display[und]" class="form-select required ajax-processed"><option value="list" selected="selected">List</option></select>';
  // Not itself captured — Drupal had not rendered a choice at this moment — but it is
  // the same real element (id, name, classes), and the placeholder text is what the
  // bug report's own screenshot showed on the live form before Display had a value.
  const BEFORE_DISPLAY_SELECT =
    '<select id="edit-field-list-display-und" name="field_list_display[und]" class="form-select required ajax-processed"><option value="">- Select a value -</option></select>';

  // "Before": the real capture, minus the whole profiles carrier — Display's own AJAX
  // has not even returned yet, so the filter/profile fields do not exist — and with
  // Display's select back to unpopulated. The OTHER relocated carrier already baked
  // into this fixture (og_group_ref's, the same earlier-capture leftover) is untouched:
  // it is unrelated to List and this test does not depend on it either way.
  const BEFORE_HTML =
    REAL.slice(0, carrier.start)
    + REAL.slice(carrier.end).replace(AFTER_DISPLAY_SELECT, BEFORE_DISPLAY_SELECT);

  /** Rendered text anywhere in the page, piercing every open shadow root — the only
   *  reliable way to check for a label that might live inside a nested shadow root
   *  (the batch adder's own carrier), not just the editor's main one. */
  async function shadowText(page: Page): Promise<string> {
    return page.evaluate(() => {
      function walk(node: Node): string {
        let text = '';
        if (node instanceof Element && node.shadowRoot) text += walk(node.shadowRoot);
        node.childNodes.forEach(child => {
          if (child.nodeType === Node.TEXT_NODE) text += child.textContent ?? '';
          else text += walk(child);
        });
        return text;
      }
      return walk(document.body);
    });
  }

  test('Display\'s real options and List\'s filter/profile fields appear once Drupal\'s AJAX actually renders them', async ({ page, context, settings }) => {
    await settings({ nodeEditor: true, combobox: false, htmlExport: false });

    await context.route(`${VAGELOS}/node/23110/edit`, route =>
      route.fulfill({ status: 200, contentType: 'text/html', body: BEFORE_HTML }));

    await page.goto(`${VAGELOS}/node/23110/edit`);
    await expect(page.locator(UI).getByLabel('Title', { exact: true })).toBeVisible({ timeout: OVERLAY_MOUNT_TIMEOUT });

    // Before Drupal's AJAX: Display has nothing to offer yet, and the fields that only
    // exist once it does are not in the DOM at all.
    const display = page.locator(UI).getByLabel('Display', { exact: true });
    await expect(display).toHaveCount(1);
    expect(await display.locator('option').count()).toBe(1);
    expect(await shadowText(page)).not.toContain('Providers by specialties');

    // Simulate Drupal's own AJAX response with the REAL markup it actually sends.
    await page.evaluate(({ afterSelect, filtersHtml }) => {
      const select = document.querySelector('#edit-field-list-display-und');
      if (select) select.outerHTML = afterSelect;

      const wrapper = document.createElement('div');
      wrapper.innerHTML = filtersHtml;
      document.querySelector('form')!.appendChild(wrapper.firstElementChild!);
    }, { afterSelect: AFTER_DISPLAY_SELECT, filtersHtml: FILTERS_AND_PROFILES_HTML });

    // Past the editor's 150ms debounce.
    await page.waitForTimeout(600);
    await expandAll(page);

    // Display's mirrored control picked up the real option — not stuck on the
    // pre-AJAX snapshot it was mounted with.
    await expect(page.locator(UI).getByLabel('Display', { exact: true })).toHaveValue('list');

    // The fields that only exist after Display was chosen are now discovered and
    // rendered — this is "the field to add a faculty member" the report said was
    // missing, alongside its filter checklists.
    const text = await shadowText(page);
    expect(text).toContain('Providers by specialties');
    expect(text).toContain('Add several');

    // And the filter checklist must NOT have been dragged into the SAME relocated
    // carrier as the profiles widget — the sibling-collision bug the fix addresses.
    // Before the fix, relocating the profiles widget swallowed the whole paragraph,
    // filter selects included.
    const specialtiesInsideProfilesCarrier = await page.evaluate(() => {
      const carriers = Array.from(document.querySelectorAll('.d7-relocated-widget'));
      return carriers.some(c =>
        c.querySelector('#edit-field-generic-paragraphs-single-und-0-field-cups-specialties-raw-und'));
    });
    expect(specialtiesInsideProfilesCarrier).toBe(false);
  });
});


test.describe('Remove span tags', () => {
  /**
   * Pasting from Word or Google Docs wraps every run of text in a styled <span>. The
   * button under a formatted field unwraps them all, in whatever the EDITOR holds: CKEditor
   * keeps its content to itself until submit, so cleaning the textarea alone would be
   * thrown away on save.
   */
  const PASTED = '<p><span style="font-family: Calibri">Our clinic</span> opens at '
    + '<span style="font-size: 11pt"><strong>9am</strong></span>.<span></span></p>';
  const CLEAN = '<p>Our clinic opens at <strong>9am</strong>.</p>';

  const editorData = (page: import('@playwright/test').Page) =>
    page.evaluate(() => (window as any).CKEDITOR.instances['edit-body-und-0-value'].getData() as string);

  const seed = async (page: import('@playwright/test').Page) => {
    await page.waitForFunction(() => !!(window as any).CKEDITOR?.instances?.['edit-body-und-0-value'],
      undefined, { timeout: RICH_EDITOR_TIMEOUT });
    await page.evaluate(html => (window as any).CKEDITOR.instances['edit-body-und-0-value'].setData(html), PASTED);
  };

  test('on the native form, it cleans what the editor holds, and Undo puts it back', async ({ page, settings }) => {
    await settings({ nodeEditor: false });
    await page.goto(`${HOST}/node/17176/edit`);
    await seed(page);

    const button = page.locator('[data-d7-span-cleanup-button]');
    // One per formatted field: the body, and not its plain-text summary.
    await expect(button).toHaveCount(1);
    await button.click();

    await expect(page.locator('[data-d7-span-cleanup-status]')).toHaveText('Removed 3 span tags.');
    expect(await editorData(page)).toBe(CLEAN);
    // The textarea too, so the autosave and anything else reading it agree.
    await expect(page.locator('#edit-body-und-0-value')).toHaveValue(CLEAN);

    await page.locator('[data-d7-span-cleanup-undo]').click();
    await expect(page.locator('[data-d7-span-cleanup-status]')).toHaveText('Span tags put back.');
    expect(await editorData(page)).toBe(PASTED);
  });

  test('says so when there is nothing to remove, and changes nothing', async ({ page, settings }) => {
    await settings({ nodeEditor: false });
    await page.goto(`${HOST}/node/17176/edit`);
    await page.waitForFunction(() => !!(window as any).CKEDITOR?.instances?.['edit-body-und-0-value'],
      undefined, { timeout: RICH_EDITOR_TIMEOUT });
    const before = await editorData(page);

    await page.locator('[data-d7-span-cleanup-button]').click();
    await expect(page.locator('[data-d7-span-cleanup-status]')).toHaveText('No span tags to remove.');
    expect(await editorData(page)).toBe(before);
    await expect(page.locator('[data-d7-span-cleanup-undo]')).toBeHidden();
  });

  test('in the two-pane editor, the button is under the body and works', async ({ page, settings }) => {
    await settings({ nodeEditor: true, combobox: false, htmlExport: false });
    await page.goto(`${HOST}/node/17176/edit`);
    await page.waitForSelector('.d7-proxy-ui-form-host', { timeout: OVERLAY_MOUNT_TIMEOUT });
    await page.waitForFunction(() => !!document.querySelector('.cke'), undefined, { timeout: RICH_EDITOR_TIMEOUT });
    await seed(page);

    const button = page.locator('[data-d7-span-cleanup-button]');
    await expect(button).toBeVisible();
    // Travelling with the relocated body, below its editor.
    const placement = await page.evaluate(() => {
      const b = document.querySelector('[data-d7-span-cleanup-button]')!;
      const cke = document.querySelector('.cke_editor_edit-body-und-0-value')!;
      return {
        inBodyCarrier: b.closest('.d7-relocated-widget') === cke.closest('.d7-relocated-widget'),
        below: b.getBoundingClientRect().top >= cke.getBoundingClientRect().bottom,
      };
    });
    expect(placement).toEqual({ inBodyCarrier: true, below: true });

    await button.click();
    await expect(page.locator('[data-d7-span-cleanup-status]')).toHaveText('Removed 3 span tags.');
    expect(await editorData(page)).toBe(CLEAN);
  });

  test('can be switched off in the popup', async ({ page, settings }) => {
    await settings({ nodeEditor: false, spanCleanup: false });
    await page.goto(`${HOST}/node/17176/edit`);
    await page.waitForFunction(() => !!(window as any).CKEDITOR?.instances?.['edit-body-und-0-value'],
      undefined, { timeout: RICH_EDITOR_TIMEOUT });
    await page.waitForTimeout(500);
    await expect(page.locator('[data-d7-span-cleanup-button]')).toHaveCount(0);
  });
});

test.describe('Connecting to Varys is optional, and nothing is sent until you do', () => {
  const VARYS_APP = 'https://varys-wine.vercel.app';
  const VARYS_API = 'https://varys.fly.dev';
  const KEY = 'vxk_' + 'a'.repeat(43);
  const EMAIL = 'x@cumc.columbia.edu';
  const OFF_COPY = 'Logs your search edits in Varys automatically. Off until you connect.';

  /** A page for the Varys app, served locally: tests must never reach the network. */
  const serveVarysApp = (context: BrowserContext) =>
    context.route(`${VARYS_APP}/**`, route => route.fulfill({
      status: 200, contentType: 'text/html', body: '<html><body>stub Varys</body></html>',
    }));

  /** What the Varys connect page does: message the extension by id. */
  const handOff = (page: Page, extensionId: string, message: unknown) =>
    page.evaluate(
      ([id, msg]) => new Promise<unknown>(resolve =>
        chrome.runtime.sendMessage(id as string, msg, response =>
          resolve(response ?? { noAnswer: chrome.runtime.lastError?.message }))),
      [extensionId, message] as const,
    );


  const connected = { key: KEY, email: EMAIL, connectedAt: '2026-10-21T12:00:00.000Z' };

  test('the popup says it is off until you connect, and nothing goes to Varys', async ({ page, context, extensionId }) => {
    const toVarys: string[] = [];
    context.on('request', r => {
      if (r.url().startsWith(VARYS_APP) || r.url().startsWith(VARYS_API)) toVarys.push(r.url());
    });

    await page.goto(`chrome-extension://${extensionId}/index.html`);
    await expect(page.getByText(OFF_COPY)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Connect to Varys' })).toBeEnabled();
    await expect(page.getByRole('button', { name: 'Disconnect' })).toHaveCount(0);

    // Opening an admin page too, which is where the extension does its work.
    await page.goto(`${HOST}/node/add/page`);
    await expect(page.locator('#edit-title')).toBeVisible();

    expect(await trustedConnection(context, extensionId)).toBeNull();
    expect(toVarys).toEqual([]);
  });

  test('Varys is a section of its own, not a row in the Features toggle list', async ({ page, extensionId }) => {
    /**
     * A toggle is a boolean in Settings. This is a credential and a host permission, so it
     * has its own section, its own storage key, and no switch that could turn it "on"
     * without going through Connect.
     */
    await page.goto(`chrome-extension://${extensionId}/index.html`);
    await expect(page.getByText(OFF_COPY)).toBeVisible();
    // The toggle list has rendered, so an empty result below cannot be "not loaded yet".
    await expect(page.getByText('Menu Parent Combobox', { exact: true })).toBeVisible();

    const rows = page.locator('li').filter({ has: page.locator('button') });
    expect(await rows.count()).toBeGreaterThan(5);
    await expect(rows.filter({ hasText: /varys/i })).toHaveCount(0);
    // And the Varys section is not itself inside one of those rows.
    await expect(page.locator('li [data-varys-connection]')).toHaveCount(0);
  });

  test('the Varys app can hand the extension a key, and the popup then shows who is connected', async ({ page, context, extensionId }) => {
    await serveVarysApp(context);
    await page.goto(`${VARYS_APP}/connect-extension?ext=${extensionId}`);

    expect(await handOff(page, extensionId, { type: 'varysConnect', key: KEY, email: EMAIL }))
      .toEqual({ ok: true });

    const stored = await trustedConnection(context, extensionId) as Record<string, unknown>;
    expect(stored).toMatchObject({ key: KEY, email: EMAIL });
    expect(Number.isNaN(Date.parse(stored.connectedAt as string))).toBe(false);

    const popup = await context.newPage();
    await popup.goto(`chrome-extension://${extensionId}/index.html`);
    await expect(popup.getByText(`Connected to Varys as ${EMAIL}`)).toBeVisible();
    await expect(popup.getByRole('button', { name: 'Disconnect' })).toBeVisible();
    await expect(popup.getByText(OFF_COPY)).toHaveCount(0);
    // The popup is told who, never the key: nothing on it can show or leak what it lacks.
    expect(await popup.content()).not.toContain('vxk_');
  });

  test('the key is out of reach of the scripts the extension runs in Drupal pages', async ({ page, context, extensionId }) => {
    /**
     * chrome.storage.local is exposed to content scripts, so a key kept there could be read by
     * anything that took over a Columbia admin tab's renderer. It lives in the extension's own
     * IndexedDB instead, which a content script cannot open: its `indexedDB` is the page's.
     */
    await serveVarysApp(context);
    await page.goto(`${VARYS_APP}/connect-extension?ext=${extensionId}`);
    expect(await handOff(page, extensionId, { type: 'varysConnect', key: KEY, email: EMAIL }))
      .toEqual({ ok: true });

    await page.goto(`${HOST}/node/add/page`);
    await expect(page.locator('#edit-title')).toBeVisible();
    const local = await inContentScript(page, context, extensionId,
      'chrome.storage.local.get(null).then(all => JSON.stringify(all))') as string;
    expect(local, 'the key is readable from a content script').not.toContain(KEY);
    const databases = await inContentScript(page, context, extensionId,
      'indexedDB.databases().then(all => all.map(d => d.name))') as string[];
    expect(databases).not.toContain(TRUSTED_DB);

    expect(await trustedConnection(context, extensionId)).toMatchObject({ key: KEY, email: EMAIL });
  });

  test('a key left in chrome.storage.local is never used', async ({ page, extensionId }) => {
    /**
     * Content scripts can WRITE chrome.storage.local too. A record found there on a fresh
     * install, or after the one move from 0.7.x, is not a credential: trusting it would let a
     * compromised page point the extension at another account.
     */
    await page.goto(`chrome-extension://${extensionId}/index.html`);
    await page.evaluate(v => chrome.storage.local.set({ varysConnection: v }),
      { key: KEY, email: 'someone-else@example.com', connectedAt: '2026-10-21T12:00:00.000Z' });
    await page.reload();

    await expect(page.getByText(OFF_COPY)).toBeVisible();
    await expect(page.getByText('Connected to Varys as')).toHaveCount(0);
  });

  test('a malformed hand-off is refused, says why, and stores nothing', async ({ page, context, extensionId }) => {
    await serveVarysApp(context);
    await page.goto(`${VARYS_APP}/connect-extension?ext=${extensionId}`);

    expect(await handOff(page, extensionId, { type: 'varysConnect', key: 'abc', email: EMAIL }))
      .toEqual({ ok: false, error: 'key' });
    expect(await handOff(page, extensionId, { type: 'somethingElse', key: KEY, email: EMAIL }))
      .toEqual({ ok: false, error: 'type' });
    expect(await trustedConnection(context, extensionId)).toBeNull();
  });

  test('a hand-off for a different account does not replace a connection; the same account may refresh its key', async ({ page, context, extensionId }) => {
    /**
     * Anything able to send the hand-off (a script injected into the Varys app, say) could
     * otherwise repoint a person's extension at another account's key, and that account's
     * drafts would then fill their pages. A different person disconnects first.
     */
    await serveVarysApp(context);
    await page.goto(`${VARYS_APP}/connect-extension?ext=${extensionId}`);
    const OTHER_KEY = 'vxk_' + 'B'.repeat(43);
    const NEW_KEY = 'vxk_' + 'C'.repeat(43);

    expect(await handOff(page, extensionId, { type: 'varysConnect', key: KEY, email: EMAIL })).toEqual({ ok: true });
    expect(await handOff(page, extensionId, { type: 'varysConnect', key: OTHER_KEY, email: 'someone.else@example.org' }))
      .toEqual({ ok: false, error: 'connected-elsewhere' });
    expect(await trustedConnection(context, extensionId)).toMatchObject({ key: KEY, email: EMAIL });

    expect(await handOff(page, extensionId, { type: 'varysConnect', key: NEW_KEY, email: EMAIL.toUpperCase() }))
      .toEqual({ ok: true });
    expect(await trustedConnection(context, extensionId)).toMatchObject({ key: NEW_KEY });
  });

  test('a page that is not the Varys app cannot reach the extension at all', async ({ page, context, extensionId }) => {
    /**
     * The manifest's externally_connectable is the first lock: Chrome does not even give
     * a page that is not listed a chrome.runtime to call. The worker's own origin check is
     * the second, covered in tests/varys-connection.spec.ts.
     */
    await context.route('https://evil.example/**', route => route.fulfill({
      status: 200, contentType: 'text/html', body: '<html><body>not Varys</body></html>',
    }));
    await page.goto('https://evil.example/connect-extension');

    const reachable = await page.evaluate(
      () => typeof (window as unknown as { chrome?: { runtime?: { sendMessage?: unknown } } })
        .chrome?.runtime?.sendMessage);
    expect(reachable).toBe('undefined');
  });

  test('Connect asks for access to the Varys API and then opens the connect page', async ({ page, extensionId }) => {
    /**
     * Chrome's permission prompt is native UI that a test cannot answer, so the two
     * extension calls are recorded and answered here. What is asserted is what the click
     * asks for: the whole Varys API origin, and the connect page for THIS extension.
     */
    await page.goto(`chrome-extension://${extensionId}/index.html`);
    await expect(page.getByText(OFF_COPY)).toBeVisible();
    await page.evaluate(() => {
      const w = window as unknown as { __asked: unknown[]; __opened: unknown[] };
      w.__asked = []; w.__opened = [];
      (chrome.permissions as { request: unknown }).request =
        (p: unknown) => { w.__asked.push(p); return Promise.resolve(true); };
      (chrome.tabs as { create: unknown }).create =
        (o: unknown) => { w.__opened.push(o); return Promise.resolve({}); };
    });

    await page.getByRole('button', { name: 'Connect to Varys' }).click();

    await expect.poll(() => page.evaluate(() => (window as unknown as { __opened: unknown[] }).__opened))
      .toEqual([{ url: `${VARYS_APP}/connect-extension?ext=${extensionId}` }]);
    expect(await page.evaluate(() => (window as unknown as { __asked: unknown[] }).__asked))
      .toEqual([{ origins: [`${VARYS_API}/*`] }]);
  });

  test('declining the access opens nothing and says so', async ({ page, extensionId }) => {
    await page.goto(`chrome-extension://${extensionId}/index.html`);
    await expect(page.getByText(OFF_COPY)).toBeVisible();
    await page.evaluate(() => {
      const w = window as unknown as { __opened: unknown[] };
      w.__opened = [];
      (chrome.permissions as { request: unknown }).request = () => Promise.resolve(false);
      (chrome.tabs as { create: unknown }).create =
        (o: unknown) => { w.__opened.push(o); return Promise.resolve({}); };
    });

    await page.getByRole('button', { name: 'Connect to Varys' }).click();

    await expect(page.locator('[data-varys-note]')).toContainText('declined');
    expect(await page.evaluate(() => (window as unknown as { __opened: unknown[] }).__opened)).toEqual([]);
    await expect(page.getByRole('button', { name: 'Connect to Varys' })).toBeEnabled();
  });

  test('an expired connection offers Reconnect, not "Connected"', async ({ page, settings, extensionId }) => {
    await settings({ varysConnection: { ...connected, expired: true } });
    await page.goto(`chrome-extension://${extensionId}/index.html`);

    await expect(page.getByText('Your Varys connection has expired.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Reconnect' })).toBeVisible();
    await expect(page.getByText(/Connected to Varys as/)).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Connect to Varys' })).toHaveCount(0);
  });

  test('a damaged stored record reads as not connected', async ({ page, settings, extensionId }) => {
    await settings({ varysConnection: { key: 'abc', email: EMAIL, connectedAt: 'then' } });
    await page.goto(`chrome-extension://${extensionId}/index.html`);

    await expect(page.getByText(OFF_COPY)).toBeVisible();
    await expect(page.getByText(/Connected to Varys as/)).toHaveCount(0);
  });

  test('Disconnect cancels the key at Varys, forgets it, and is back to off', async ({ page, context, settings, extensionId }) => {
    const seen: { method: string; authorization: string | undefined; url: string }[] = [];
    await context.route(`${VARYS_API}/**`, route => {
      const request = route.request();
      seen.push({ method: request.method(), authorization: request.headers()['authorization'], url: request.url() });
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
    });
    // A save still waiting to go, and a notice not yet shown: this person's, and nobody's
    // after they disconnect.
    await settings({
      varysConnection: connected,
      varysQueue: [{ request: { page_url: 'https://www.cuimc.columbia.edu/news/foo' }, queuedAt: Date.now(), email: EMAIL }],
      varysPendingNotice: { host: 'www.cuimc.columbia.edu', notice: { message: 'Logged.' }, storedAt: Date.now() },
    });
    await page.goto(`chrome-extension://${extensionId}/index.html`);
    await expect(page.getByText(`Connected to Varys as ${EMAIL}`)).toBeVisible();

    await page.getByRole('button', { name: 'Disconnect' }).click();

    await expect(page.getByText(OFF_COPY)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Connect to Varys' })).toBeVisible();
    await expect(page.locator('[data-varys-note]')).toHaveCount(0);
    expect(await trustedConnection(context, extensionId)).toBeNull();
    expect(await page.evaluate(() => chrome.storage.local.get(['varysQueue', 'varysPendingNotice']))).toEqual({});
    expect(await trustedStoreOp(context, extensionId, 'get', 'varysQueue')).toBeNull();
    expect(seen).toEqual([{
      method: 'DELETE',
      authorization: `Bearer ${KEY}`,
      url: `${VARYS_API}/api/extension/connection`,
    }]);
  });

  test('Disconnect still works when Varys cannot be reached, and says the key is still live', async ({ page, context, settings, extensionId }) => {
    await context.route(`${VARYS_API}/**`, route => route.abort('failed'));
    await settings({ varysConnection: connected });
    await page.goto(`chrome-extension://${extensionId}/index.html`);
    await expect(page.getByText(`Connected to Varys as ${EMAIL}`)).toBeVisible();

    await page.getByRole('button', { name: 'Disconnect' }).click();

    await expect(page.getByText(OFF_COPY)).toBeVisible();
    await expect(page.locator('[data-varys-note]')).toContainText('could not be reached');
    expect(await trustedConnection(context, extensionId)).toBeNull();
  });

  for (const status of [404, 500, 503]) {
    test(`Disconnect when Varys answers ${status} says it could not cancel the key, not that it was unreachable`, async ({ page, context, settings, extensionId }) => {
      /**
       * Varys WAS reached. Telling someone it could not be reached sends them to check
       * their network for a fault that is on the server, so this is its own message, and
       * it says what actually protects them: an unused key stops working after 90 days.
       */
      await context.route(`${VARYS_API}/**`, route => route.fulfill({
        status, contentType: 'application/json', body: '{"detail":"nope"}',
      }));
      await settings({ varysConnection: connected });
      await page.goto(`chrome-extension://${extensionId}/index.html`);
      await expect(page.getByText(`Connected to Varys as ${EMAIL}`)).toBeVisible();

      await page.getByRole('button', { name: 'Disconnect' }).click();

      await expect(page.getByText(OFF_COPY)).toBeVisible();
      const note = page.locator('[data-varys-note]');
      await expect(note).toContainText("couldn't cancel the key");
      await expect(note).toContainText('90 days');
      await expect(note).not.toContainText('could not be reached');
      expect(await trustedConnection(context, extensionId)).toBeNull();
    });
  }

  test('Disconnect with an already-dead key (401) is a clean disconnect, with no warning', async ({ page, context, settings, extensionId }) => {
    // A key Varys already refuses cannot be used by anyone, so there is nothing to warn about.
    await context.route(`${VARYS_API}/**`, route => route.fulfill({
      status: 401, contentType: 'application/json', body: '{"detail":"expired"}',
    }));
    await settings({ varysConnection: connected });
    await page.goto(`chrome-extension://${extensionId}/index.html`);
    await expect(page.getByText(`Connected to Varys as ${EMAIL}`)).toBeVisible();

    await page.getByRole('button', { name: 'Disconnect' }).click();

    await expect(page.getByText(OFF_COPY)).toBeVisible();
    await expect(page.locator('[data-varys-note]')).toHaveCount(0);
    expect(await trustedConnection(context, extensionId)).toBeNull();
  });
});

test.describe('Recording a node save for Varys', () => {
  const KEY = 'vxk_' + 'a'.repeat(43);
  const connected = { key: KEY, email: 'x@cumc.columbia.edu', connectedAt: '2026-10-21T12:00:00.000Z' };

  /**
   * Listens in the service worker for every message a content script sends, so a test can
   * read back what the page handed over. The worker's own handlers are not involved.
   */
  const listenInWorker = async (context: BrowserContext) => {
    const [worker] = context.serviceWorkers();
    await worker.evaluate(() => {
      const w = self as unknown as { __seen: unknown[] };
      w.__seen = [];
      chrome.runtime.onMessage.addListener(message => {
        if (message?.type) w.__seen.push(message);
        return false;
      });
    });
    return () => worker.evaluate(() => (self as unknown as { __seen: any[] }).__seen);
  };

  const submitsSeen = async (seen: () => Promise<any[]>) =>
    (await seen()).filter(m => m.type === 'varysSubmit');

  /** Fills the title, presses a Save button the way a click does, and waits for the POST. */
  const save = async (page: Page, buttonSelector: string, fill: Record<string, string> = {}) => {
    await page.evaluate(values => {
      for (const [name, value] of Object.entries(values)) {
        (document.querySelector(`[name="${name}"]`) as HTMLInputElement).value = value;
      }
    }, fill);
    await Promise.all([
      page.waitForRequest(r => r.method() === 'POST'),
      page.evaluate(selector => (document.querySelector(selector) as HTMLElement).click(), buttonSelector),
    ]);
  };

  for (const nodeEditor of [false, true]) {
    test(`a connected browser sends an edit form's Save to the worker, with the Two-Pane Editor ${nodeEditor ? 'on' : 'off'}`, async ({ page, context, settings }) => {
      await settings({ varysConnection: connected, nodeEditor });
      const seen = await listenInWorker(context);

      await page.goto(`${HOST}/node/23110/edit`);
      // The form says when a capture is listening, so the click below cannot beat it.
      await expect(page.locator('form.node-form[data-d7-varys-capture]')).toHaveCount(1);

      await save(page, '#edit-submit-publish', { 'title_field[und][0][value]': 'A better title' });

      await expect.poll(async () => (await submitsSeen(seen)).length).toBe(1);
      const [message] = await submitsSeen(seen);
      expect(message).toMatchObject({
        formPath: '/node/23110/edit',
        pageUrl: `${HOST}/node/23110`,
        nodeId: '23110',
        contentType: 'list',
        button: 'publish',
        isNew: false,
      });
      expect(message.before.title).toBe('');
      expect(message.after.title).toBe('A better title');
      expect(typeof message.bodyChangeRatio).toBe('number');
    });
  }

  test('a connected browser with the Two-Pane Editor on waits for the rich editors once, not twice', async ({ page, context, settings }) => {
    /**
     * The capture and the editor both need CKEditor to have finished building, and each used
     * to start its own wait, so every probe went to the worker twice. On a form with no editor
     * library one wait is exactly four probes: the first look and three retries.
     */
    await settings({ varysConnection: connected, nodeEditor: true });
    const seen = await listenInWorker(context);

    await page.goto(`${HOST}/node/23110/edit`);
    await expect(page.locator('form.node-form[data-d7-varys-capture]')).toHaveCount(1);
    await page.waitForTimeout(1500);

    const probes = (await seen()).filter(m => m.type === 'richEditorLifecycle' && m.op === 'probe');
    expect(probes).toHaveLength(4);
  });

  test('a new page is sent with a before of null', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected });
    const seen = await listenInWorker(context);

    await page.goto(`${HOST}/node/add/news`);
    await expect(page.locator('form.node-form[data-d7-varys-capture]')).toHaveCount(1);
    await save(page, '#edit-submit', {
      'title_field[und][0][value]': 'A news story',
      // This fixture marks the summary required, and Chrome will not submit past it.
      'field_summary[und][0][value]': 'A summary.',
      'body[und][0][value]': '<p>Columbia opens a new asthma program for adults this fall.</p>',
    });

    await expect.poll(async () => (await submitsSeen(seen)).length).toBe(1);
    const [message] = await submitsSeen(seen);
    expect('before' in message).toBe(true);
    expect(message.before).toBeNull();
    expect(message).toMatchObject({ isNew: true, nodeId: null, pageUrl: null, contentType: 'news', button: 'save' });
    expect(message.after.new_sentences).toEqual(['Columbia opens a new asthma program for adults this fall.']);
  });

  const staysSilent = (label: string, stored: (() => Record<string, unknown>) | null) =>
    test(`${label}: nothing is recorded and nothing is sent`, async ({ page, context, settings }) => {
      if (stored) await settings({ varysConnection: stored() });
      const seen = await listenInWorker(context);

      await page.goto(`${HOST}/node/23110/edit`);
      // The page asked the worker whether it is connected, and was told no: that is the
      // check having run, which a page that never asked could not claim.
      await expect.poll(async () => (await seen()).some(m => m.type === 'varysStatus')).toBe(true);

      await save(page, '#edit-submit-publish', { 'title_field[und][0][value]': 'A better title' });
      await page.waitForTimeout(500);

      expect(await submitsSeen(seen)).toEqual([]);
      expect((await seen()).filter(m => m.type === 'readRichEditor' || m.type === 'varysFormOpened')).toEqual([]);
      await expect(page.locator('[data-d7-varys-capture]')).toHaveCount(0);
    });

  staysSilent('a browser that never connected', null);
  // A connection Varys has refused still records (ruling R24): its save is queued and the
  // editor told to reconnect. See "an expired connection still records the save" below.
});

interface VarysCall {
  method: string;
  path: string;
  /** The query string with its `?`, or '' when there is none. */
  search: string;
  authorization: string | undefined;
  body: any;
}
type VarysAnswer = { status: number; body?: unknown } | 'abort';

/**
 * A tab for testing the worker on its own: node-add-news-ckeditor.html, with its rich editor,
 * on an admin path. The content script runs there, so a message can come from the tab, but
 * neither Varys panel does. On a node form one of them asks Varys for itself as the page
 * opens (suggestions on an edit form, drafts on an add form), and the worker tests count
 * every request the worker makes.
 */
const WORKER_TAB = `${HOST}/admin/d7-test/news-ckeditor`;
/** The same tab on another Columbia host, one the stubbed Varys does not track. */
const VAGELOS_WORKER_TAB = 'https://vagelos.columbia.edu/admin/d7-test/news-ckeditor';

/**
 * Stands in for Varys, and records every request the worker makes to it.
 *
 * CORS is answered in full, preflight included, because in a test the optional host
 * permission for Varys cannot be granted without a prompt nobody can click, so the worker's
 * fetch is a cross-origin request like any page's. In use, Connect grants that permission.
 */
const stubVarys = async (context: BrowserContext, answer: (call: VarysCall) => VarysAnswer | Promise<VarysAnswer>) => {
  const calls: VarysCall[] = [];
  const cors = {
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'authorization, content-type',
    'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
  };
  await context.route('**varys.fly.dev/**', async route => {
    const request = route.request();
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    const url = new URL(request.url());
    const call: VarysCall = {
      method: request.method(),
      path: url.pathname,
      search: url.search,
      authorization: request.headers()['authorization'],
      body: request.postData() ? request.postDataJSON() : null,
    };
    calls.push(call);
    const a = await answer(call);
    if (a === 'abort') return route.abort('failed');
    return route.fulfill({
      status: a.status, headers: cors, contentType: 'application/json', body: JSON.stringify(a.body ?? {}),
    });
  });
  return calls;
};

/**
 * Evaluates `expression` in the extension's content script in the tab: its own isolated world,
 * over CDP. What the scripts the extension runs inside a page can see and do is exactly what
 * this sees and does.
 */
const inContentScript = async (page: Page, context: BrowserContext, extensionId: string, expression: string) => {
  const cdp = await context.newCDPSession(page);
  try {
    const worlds: { id: number; origin: string; auxData?: { frameId?: string } }[] = [];
    cdp.on('Runtime.executionContextCreated', e => worlds.push(e.context));
    await cdp.send('Runtime.enable');
    const { frameTree } = await cdp.send('Page.getFrameTree');
    const ours = () => worlds.find(w =>
      w.origin === `chrome-extension://${extensionId}` && w.auxData?.frameId === frameTree.frame.id);
    // The content script is injected once the page is idle, which can be just after `load`.
    for (let waited = 0; !ours() && waited < 10_000; waited += 100) await page.waitForTimeout(100);
    const world = ours();
    if (!world) throw new Error('The extension has no content script in this tab.');

    const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', {
      contextId: world.id, awaitPromise: true, returnByValue: true, expression,
    });
    if (exceptionDetails) throw new Error(exceptionDetails.text);
    return result.value;
  } finally {
    await cdp.detach();
  }
};

/**
 * Sends the worker a message the way the panel will, from a content script in the tab.
 *
 * A message from an extension page would reach the worker too, but with that page as its
 * sender, and the insert acts on the SENDER's tab. So this sends from the content script's
 * own isolated world, and the worker sees the fixture tab.
 */
const asContentScript = (page: Page, context: BrowserContext, extensionId: string, message: unknown) =>
  inContentScript(page, context, extensionId,
    `new Promise(resolve => chrome.runtime.sendMessage(${JSON.stringify(message)}, response =>
      resolve(response === undefined ? { noAnswer: chrome.runtime.lastError?.message } : response)))`);

test.describe('Sending a save to Varys, and telling the editor what happened', () => {
  const KEY = 'vxk_' + 'a'.repeat(43);
  const EMAIL = 'x@cumc.columbia.edu';
  const connected = { key: KEY, email: EMAIL, connectedAt: '2026-10-21T12:00:00.000Z' };
  const FORM = `${HOST}/node/23110/edit`;
  /** Where Drupal sends the editor after a good save: the page's alias, a public path. */
  const PUBLIC = `${HOST}/news/foo`;
  const SITES = { email: EMAIL, user_id: '00000000-0000-0000-0000-000000000001', sites: ['cuimc.columbia.edu'] };
  const LOGGED = {
    save_id: 41, edit_id: 7, outcome: 'logged', change_type: 'meta',
    message: 'Logged in Varys as a title and description change.',
  };
  const UNTRACKED = "This site isn't in Varys, so nothing was logged.";
  const UNREACHABLE = "Varys couldn't be reached. This save will be sent when it can.";
  const EXPIRED = 'Your Varys connection has expired. Reconnect from the extension menu to log this save.';

  /** Varys as it is when all is well: it tracks this site and logs the save. */
  const varysUp = (save: VarysAnswer = { status: 200, body: LOGGED }, sites = SITES) => (call: VarysCall): VarysAnswer => {
    if (call.path === '/api/extension/connection') return { status: 200, body: sites };
    if (call.path === '/api/extension/saves') return save;
    return { status: 404, body: { detail: 'Not Found' } };
  };

  const savesIn = (calls: VarysCall[]) => calls.filter(c => c.method === 'POST' && c.path === '/api/extension/saves');

  /**
   * The public page, as the answer to a good Save: a page that moves its own address to
   * PUBLIC before it finishes loading.
   *
   * Drupal answers a good save with a 302 to the page, and so did this, until it turned out
   * that Playwright does not intercept the request a fulfilled redirect leads to: the browser
   * fetched the LIVE www.cuimc.columbia.edu/news/foo from the network. history.replaceState
   * leaves the tab where the redirect would, at the public page and loaded, which is all the
   * worker looks at, with nothing leaving the machine. The content script does not run on that
   * address (the manifest matches /admin/* and /node/* only), so anything shown on the page
   * was put there by the worker.
   */
  const publicPage = `<!doctype html><html><head><title>Foo</title>
    <script>history.replaceState(null, '', ${JSON.stringify(PUBLIC)});</script></head>
    <body><h1>Foo</h1></body></html>`;

  /** Drupal answering Save the way a good save is answered: with the page. */
  const saveGoesThrough = (context: BrowserContext) =>
    context.route(FORM, route => route.request().method() === 'POST'
      ? route.fulfill({ status: 200, contentType: 'text/html', body: publicPage })
      : route.fallback());

  const openForm = async (page: Page) => {
    await page.goto(FORM);
    await expect(page.locator('form.node-form[data-d7-varys-capture]')).toHaveCount(1);
  };

  /** Edits the search description (and any other named fields), presses Save and publish, and waits for where it lands. */
  const saveAndPublish = async (page: Page, fields: Record<string, string> = {}) => {
    await page.evaluate(values => {
      for (const [name, value] of Object.entries(values)) {
        (document.querySelector(`[name="${name}"]`) as HTMLInputElement).value = value;
      }
    }, { 'metatags[und][description][value]': 'A clearer description of our faculty.', ...fields });
    await Promise.all([
      page.waitForEvent('load'),
      page.evaluate(() => (document.querySelector('#edit-submit-publish') as HTMLElement).click()),
    ]);
  };

  const worker = (context: BrowserContext) => context.serviceWorkers()[0];
  /** What the worker keeps under `key`: the queue from the trusted store, anything else from chrome.storage.local. */
  const stored = async (context: BrowserContext, key: string) => key === 'varysQueue'
    ? (await trustedStoreOp(context, worker(context).url().split('/')[2], 'get', key)) ?? undefined
    : worker(context).evaluate(k => chrome.storage.local.get(k).then(r => r[k]), key);
  const sessionKeys = (context: BrowserContext) =>
    worker(context).evaluate(() => chrome.storage.session.get(null).then(r => Object.keys(r)));

  /**
   * The suggestions panel asks Varys about a form as it opens: the list of sites, then the
   * page, when the site is one Varys tracks. Waits for that, so a test can tell what the SAVE
   * sent from what the panel asked, and so the save's own site check finds the list cached.
   * Returns how many calls had been made by then.
   */
  const panelHasAsked = async (context: BrowserContext, calls: VarysCall[], tracked = true) => {
    await expect.poll(async () => (await sessionKeys(context)).includes('varysSites')).toBe(true);
    if (tracked) await expect.poll(() => calls.some(c => c.path === '/api/extension/suggestions')).toBe(true);
    return calls.length;
  };
  /** What reached Varys after call `from`, leaving out the panel asking about each form that opened. */
  const sentSince = (calls: VarysCall[], from: number) =>
    calls.slice(from).filter(c => !c.path.startsWith('/api/extension/suggestions'));

  test('logs a search edit', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    const calls = await stubVarys(context, varysUp());
    await saveGoesThrough(context);

    await openForm(page);
    await saveAndPublish(page);
    expect(page.url()).toBe(PUBLIC);

    await expect.poll(() => savesIn(calls).length).toBe(1);
    const [save] = savesIn(calls);
    expect(save.authorization).toBe(`Bearer ${KEY}`);
    // The page's public address, from where Drupal landed, never the edit form's.
    expect(save.body.page_url).toBe(PUBLIC);
    expect(save.body).toMatchObject({ node_id: '23110', content_type: 'list', button: 'publish' });
    expect('before' in save.body).toBe(true);
    expect(save.body.after.meta_description).toBe('A clearer description of our faculty.');
    expect(save.body.before.meta_description).not.toBe(save.body.after.meta_description);

    // Shown on the public page itself, which the content script never runs on: so the worker
    // injected it, which proves its host permission reaches a path outside /admin and /node.
    await expect(page.getByText(LOGGED.message)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Undo' })).toBeVisible();
    expect(await stored(context, 'varysPendingNotice')).toBeUndefined();
  });

  /**
   * The captured list form, served with its alias box holding `alias` (the capture is
   * value-scrubbed, so the box is empty) and, when asked, a View tab pointing at it.
   * Registered first, so saveGoesThrough's POST answer still comes before it.
   */
  const formWithAlias = (context: BrowserContext, opts: { box?: string; viewTab?: string }) =>
    context.route(FORM, route => {
      if (route.request().method() !== 'GET') return route.fallback();
      let html = read('captured/list-populated.html');
      if (opts.box !== undefined) {
        html = html.replace('id="edit-path-alias" name="path[alias]" value=""',
          `id="edit-path-alias" name="path[alias]" value="${opts.box}"`);
      }
      if (opts.viewTab !== undefined) {
        html = html.replace(/(<body[^>]*>)/, `$1<ul class="tabs primary"><li><a href="${opts.viewTab}">View</a></li>`
          + `<li><a href="/node/23110/edit">Edit</a></li></ul>`);
      }
      return route.fulfill({ status: 200, contentType: 'text/html', body: html });
    });

  test('a save with pathauto unticked and the alias left alone sends the same, real alias before and after', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    const calls = await stubVarys(context, varysUp());
    await formWithAlias(context, { box: 'faculty/our-list' });
    await saveGoesThrough(context);

    await openForm(page);
    // On this form pathauto is ticked and the box holds the page's alias, disabled.
    expect(await page.evaluate(() => ({
      pathauto: (document.querySelector('[name="path[pathauto]"]') as HTMLInputElement).checked,
      alias: (document.querySelector('[name="path[alias]"]') as HTMLInputElement).value,
    }))).toEqual({ pathauto: true, alias: 'faculty/our-list' });
    await page.evaluate(() => {
      (document.querySelector('[name="path[pathauto]"]') as HTMLInputElement).checked = false;
    });
    await saveAndPublish(page);

    await expect.poll(() => savesIn(calls).length).toBe(1);
    const [save] = savesIn(calls);
    expect(save.body.after.alias).toBe('faculty/our-list');
    expect(save.body.before.alias).toBe(save.body.after.alias);
  });

  test('an empty alias box under pathauto still records the alias the page has, from its View tab', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    const calls = await stubVarys(context, varysUp());
    await formWithAlias(context, { viewTab: '/faculty/our-list' });
    await saveGoesThrough(context);

    await openForm(page);
    await saveAndPublish(page);

    await expect.poll(() => savesIn(calls).length).toBe(1);
    const [save] = savesIn(calls);
    expect(save.body.after.alias).toBe('faculty/our-list');
    expect(save.body.before.alias).toBe('faculty/our-list');
  });

  test('a save carries the Summary, and says nothing was filled from Varys when nothing was', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    const calls = await stubVarys(context, varysUp());
    await saveGoesThrough(context);

    await openForm(page);
    const before = await page.evaluate(() =>
      (document.querySelector('[name="field_summary[und][0][value]"]') as HTMLTextAreaElement).value);
    await saveAndPublish(page, { 'field_summary[und][0][value]': 'What the search result should say.' });

    await expect.poll(() => savesIn(calls).length).toBe(1);
    const [save] = savesIn(calls);
    expect(save.body.after.summary).toBe('What the search result should say.');
    expect(save.body.before.summary).toBe(before);
    expect(save.body.varys_filled).toEqual([]);
  });

  test('failed save is not sent', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    const calls = await stubVarys(context, varysUp());

    await openForm(page);
    const opened = await panelHasAsked(context, calls);
    // Drupal answers with the edit form again, which is what a validation error looks like.
    await saveAndPublish(page);
    expect(page.url()).toBe(FORM);
    await expect(page.locator('form.node-form[data-d7-varys-capture]')).toHaveCount(1);

    // The worker judged it and let it go: nothing is left waiting to be sent later.
    await expect.poll(async () => (await sessionKeys(context)).filter(k => k.startsWith('varysPending:'))).toEqual([]);
    await page.waitForTimeout(1000);
    expect(sentSince(calls, opened)).toEqual([]);
    await expect(page.locator('#d7-varys-notice')).toHaveCount(0);
    expect(await stored(context, 'varysPendingNotice')).toBeUndefined();
  });

  test('a failed save, then a good one, sends the before the form first opened with', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    const calls = await stubVarys(context, varysUp());
    // The first Save fails validation, and Drupal re-renders the form with what was submitted.
    // The second goes through.
    let attempts = 0;
    await context.route(FORM, route => {
      if (route.request().method() !== 'POST') return route.fallback();
      attempts++;
      if (attempts > 1) return route.fulfill({ status: 200, contentType: 'text/html', body: publicPage });
      return route.fulfill({
        status: 200, contentType: 'text/html',
        body: read('captured/list-populated.html').replace(
          'name="title_field[und][0][value]" value=""', 'name="title_field[und][0][value]" value="Attempt one"'),
      });
    });

    await openForm(page);
    // The worker has heard the form open, so it holds the before it opened with.
    await expect.poll(async () => (await sessionKeys(context)).some(k => k.startsWith('varysForm:'))).toBe(true);

    await saveAndPublish(page, { 'title_field[und][0][value]': 'Attempt one' });
    expect(page.url()).toBe(FORM);
    await expect(page.locator('form.node-form[data-d7-varys-capture]')).toHaveCount(1);
    await expect(page.locator('[name="title_field[und][0][value]"]')).toHaveValue('Attempt one');

    await saveAndPublish(page, { 'title_field[und][0][value]': 'Attempt two' });
    expect(page.url()).toBe(PUBLIC);

    await expect.poll(() => savesIn(calls).length).toBe(1);
    const [save] = savesIn(calls);
    // The page started with no title. "Attempt one" was never saved, so it is not the before.
    expect(save.body.before.title).toBe('');
    expect(save.body.after.title).toBe('Attempt two');
  });

  test('unreachable varys queues', async ({ page, context, settings, extensionId }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    const calls = await stubVarys(context, () => 'abort');
    await saveGoesThrough(context);

    await openForm(page);
    await saveAndPublish(page);

    await expect(page.getByText(UNREACHABLE)).toBeVisible();
    expect(savesIn(calls)).toHaveLength(1);
    const queue = await stored(context, 'varysQueue') as any[];
    expect(queue).toHaveLength(1);
    expect(queue[0]).toMatchObject({ email: EMAIL, request: { page_url: PUBLIC, node_id: '23110' } });
    // Varys was never reached, so the key is not in doubt.
    expect((await trustedConnection(context, extensionId) as any).expired).toBeUndefined();
  });

  test('expired key queues and flags', async ({ page, context, settings, extensionId }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    await stubVarys(context, () => ({ status: 401, body: { detail: 'This key has expired.' } }));
    await saveGoesThrough(context);

    await openForm(page);
    await saveAndPublish(page);

    await expect(page.getByText(EXPIRED)).toBeVisible();
    expect((await trustedConnection(context, extensionId) as any).expired).toBe(true);
    expect(await stored(context, 'varysQueue')).toHaveLength(1);
  });

  test('nothing is sent when not connected', async ({ page, context, settings, extensionId }) => {
    /**
     * Connected when the form opened, so the page records the save, and disconnected by the
     * time it is pressed. The worker checks the stored connection again for every save,
     * because the page asked only once, at load.
     */
    await settings({ varysConnection: connected, nodeEditor: false });
    const calls = await stubVarys(context, varysUp());
    await saveGoesThrough(context);

    await openForm(page);
    const opened = await panelHasAsked(context, calls);
    await trustedStoreOp(context, extensionId, 'delete', 'varysConnection');
    await saveAndPublish(page);
    expect(page.url()).toBe(PUBLIC);

    await page.waitForTimeout(1500);
    // Exactly nothing: the save lands on the public page, where no panel asks anything.
    expect(calls.slice(opened)).toEqual([]);
    await expect(page.locator('#d7-varys-notice')).toHaveCount(0);
    expect(await stored(context, 'varysPendingNotice')).toBeUndefined();
    expect(await stored(context, 'varysQueue')).toBeUndefined();
  });

  test('a save on a site Varys does not track is not sent, and says so', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    const calls = await stubVarys(context, varysUp(undefined, { ...SITES, sites: ['vagelos.columbia.edu'] }));
    await saveGoesThrough(context);

    await openForm(page);
    // The panel fetches the list as the form opens, and is told the site is not tracked.
    await panelHasAsked(context, calls, false);
    await saveAndPublish(page);

    await expect(page.getByText(UNTRACKED)).toBeVisible();
    expect(calls.map(c => c.path)).toEqual(['/api/extension/connection']);
  });

  test('Undo on the notice takes the save back out of Varys', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    const calls = await stubVarys(context, call => call.path === '/api/extension/saves/41/undo'
      ? { status: 200, body: { edit_id: 7, status: 'undone', message: 'Removed from Varys.' } }
      : varysUp()(call));
    await saveGoesThrough(context);

    await openForm(page);
    await saveAndPublish(page);
    await page.getByRole('button', { name: 'Undo' }).click();

    await expect(page.getByText('Removed from Varys.')).toBeVisible();
    const undo = calls.find(c => c.path === '/api/extension/saves/41/undo');
    expect(undo).toMatchObject({ method: 'POST', authorization: `Bearer ${KEY}` });
  });

  test('a save planted in chrome.storage.local is never sent', async ({ page, context, extensionId, settings }) => {
    /**
     * Content scripts can write chrome.storage.local, so a queue kept there was a way to have a
     * forged save sent to Varys under this person's key. The queue lives in the trusted store;
     * anything found in the old place after install is never read.
     */
    await settings({ varysConnection: connected, nodeEditor: false });
    const planted = {
      page_url: `${HOST}/news/planted`, node_id: '1', content_type: 'news', button: 'publish',
      body_change_ratio: 0, before: null, after: { title: 'Planted' },
    };
    const extensionPage = await context.newPage();
    await extensionPage.goto(`chrome-extension://${extensionId}/index.html`);
    await extensionPage.evaluate(entry => chrome.storage.local.set({ varysQueue: [entry] }),
      { request: planted, queuedAt: Date.now() - 60_000, email: EMAIL });
    await extensionPage.close();
    const calls = await stubVarys(context, varysUp());
    await saveGoesThrough(context);

    await openForm(page);
    await saveAndPublish(page);

    await expect(page.getByText(LOGGED.message)).toBeVisible();
    expect(savesIn(calls).map(c => c.body.page_url)).toEqual([PUBLIC]);
  });

  test('saves queued while Varys was away go first, the next time one is sent', async ({ page, context, settings }) => {
    const older = {
      page_url: `${HOST}/news/older`, node_id: '23000', content_type: 'news', button: 'publish',
      body_change_ratio: 0, before: null, after: { title: 'Older' },
    };
    await settings({
      varysConnection: connected,
      nodeEditor: false,
      varysQueue: [{ request: older, queuedAt: Date.now() - 60_000, email: EMAIL }],
    });
    const calls = await stubVarys(context, varysUp());
    await saveGoesThrough(context);

    await openForm(page);
    await saveAndPublish(page);

    await expect.poll(() => savesIn(calls).length).toBe(2);
    expect(savesIn(calls).map(c => c.body.page_url)).toEqual([`${HOST}/news/older`, PUBLIC]);
    // Sent, so nothing is left waiting: an empty queue is not kept at all.
    await expect.poll(() => stored(context, 'varysQueue')).toBeUndefined();
    await expect(page.getByText(LOGGED.message)).toBeVisible();
  });

  test('the worker may inject into a public page of a Columbia site, outside /admin and /node', async ({ page, context, extensionId }) => {
    /**
     * What the notice depends on, checked directly on pages loaded the ordinary way. The
     * manifest's host permissions name /admin/* and /node/* paths, but Chrome ignores the path
     * of a host permission when injecting a script, so the whole Columbia host is reachable.
     * Another domain is not, which is when the notice waits for the next page instead.
     */
    expect(extensionId).toBeTruthy();
    await context.route(PUBLIC, route => route.fulfill({
      status: 200, contentType: 'text/html', body: '<!doctype html><html><head><title>Public page</title></head><body></body></html>',
    }));
    await context.route('https://elsewhere.example/**', route => route.fulfill({
      status: 200, contentType: 'text/html', body: '<!doctype html><html><head><title>Elsewhere</title></head><body></body></html>',
    }));
    const injectInto = (url: string) => worker(context).evaluate(async u => {
      const [tab] = await chrome.tabs.query({ url: u });
      try {
        const [result] = await chrome.scripting.executeScript({ target: { tabId: tab.id! }, func: () => document.title });
        return result?.result;
      } catch (err) {
        return `refused: ${(err as Error).message}`;
      }
    }, url);

    await page.goto(PUBLIC);
    expect(await injectInto(PUBLIC)).toBe('Public page');

    await page.goto('https://elsewhere.example/page');
    expect(await injectInto('https://elsewhere.example/page')).toMatch(/^refused:/);
  });

  test('a notice that cannot be shown in its tab is shown on the next page of the site', async ({ page, context, settings }) => {
    /**
     * The worker injects the notice into the tab the save was made in. When it cannot (here
     * the tab is closed while Varys is still answering; equally a page the extension may not
     * touch), the notice waits for the content script's next page on the same site.
     */
    await settings({ varysConnection: connected, nodeEditor: false });
    let answerSave!: () => void;
    const held = new Promise<void>(resolve => { answerSave = resolve; });
    const calls = await stubVarys(context, async call => {
      if (call.path === '/api/extension/saves') await held;
      return varysUp()(call);
    });
    await saveGoesThrough(context);

    await openForm(page);
    await saveAndPublish(page);
    await expect.poll(() => savesIn(calls).length).toBe(1);
    const next = await context.newPage();
    await page.close();
    answerSave();

    await expect.poll(() => stored(context, 'varysPendingNotice'))
      .toMatchObject({ host: 'www.cuimc.columbia.edu', notice: { message: LOGGED.message } });

    await next.goto(`${HOST}/admin/content`);
    await expect(next.getByText(LOGGED.message)).toBeVisible();
    // Once: it is gone from storage, so the page after this one does not repeat it.
    await expect.poll(() => stored(context, 'varysPendingNotice')).toBeUndefined();
  });

  test('a save Varys calls malformed is dropped, never queued', async ({ page, context, settings }) => {
    /** A 422 is a bug in this extension, and would fail the same way however often it is retried. */
    await settings({ varysConnection: connected, nodeEditor: false });
    const calls = await stubVarys(context, varysUp({ status: 422, body: { detail: [{ msg: 'field required' }] } }));
    await saveGoesThrough(context);

    await openForm(page);
    await saveAndPublish(page);

    await expect.poll(() => savesIn(calls).length).toBe(1);
    await page.waitForTimeout(1000);
    expect(await stored(context, 'varysQueue')).toBeUndefined();
    await expect(page.locator('#d7-varys-notice')).toHaveCount(0);
    expect(await stored(context, 'varysPendingNotice')).toBeUndefined();
  });

  test('an expired connection still records the save: it is queued, and the editor told to reconnect', async ({ page, context, settings }) => {
    /**
     * Ruling R24. This replaced "a connection Varys has refused: nothing is recorded", which
     * dropped every save made after a 401 without a word. Nothing goes to Varys under a key it
     * has refused; the save waits in the queue for the same person to reconnect.
     */
    await settings({ varysConnection: { ...connected, expired: true }, nodeEditor: false });
    const calls = await stubVarys(context, varysUp());
    await saveGoesThrough(context);

    await openForm(page);
    await saveAndPublish(page);

    await expect(page.getByText(EXPIRED)).toBeVisible();
    const queue = await stored(context, 'varysQueue') as any[];
    expect(queue).toHaveLength(1);
    expect(queue[0]).toMatchObject({ email: EMAIL, request: { page_url: PUBLIC } });
    expect(calls).toEqual([]);
  });

  test('an expired connection does not queue a save on a site the cached list says Varys does not track', async ({ page, context, settings }) => {
    /**
     * The key is dead, so Varys cannot be asked; the list it last gave this person can. Queued,
     * this save would tell the editor to reconnect and then be dropped by the flush without a
     * word. The list is two days old: an expired key never refreshes it, so any age counts.
     */
    await settings({ varysConnection: { ...connected, expired: true }, nodeEditor: false });
    const calls = await stubVarys(context, varysUp());
    await saveGoesThrough(context);
    await worker(context).evaluate(email => chrome.storage.session.set({
      varysSites: { email, sites: ['nursing.columbia.edu'], fetchedAt: Date.now() - 2 * 24 * 60 * 60 * 1000 },
    }), EMAIL);

    await openForm(page);
    await saveAndPublish(page);

    await expect(page.getByText(UNTRACKED)).toBeVisible();
    await expect(page.getByText(EXPIRED)).toHaveCount(0);
    expect(await stored(context, 'varysQueue')).toBeUndefined();
    expect(calls).toEqual([]);
  });

  test('a save Varys refuses with a 401 after the site check is queued, and the key flagged', async ({ page, context, settings, extensionId }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    const calls = await stubVarys(context, varysUp({ status: 401, body: { detail: 'This key has expired.' } }));
    await saveGoesThrough(context);

    await openForm(page);
    await panelHasAsked(context, calls);
    await saveAndPublish(page);

    await expect(page.getByText(EXPIRED)).toBeVisible();
    expect(sentSince(calls, 0).map(c => `${c.method} ${c.path}`))
      .toEqual(['GET /api/extension/connection', 'POST /api/extension/saves']);
    expect((await trustedConnection(context, extensionId) as any).expired).toBe(true);
    expect(await stored(context, 'varysQueue')).toHaveLength(1);
  });

  test('a save Varys answers with a 503 is queued, and the editor told it will be sent', async ({ page, context, settings, extensionId }) => {
    // A 5xx is Varys's deliberate answer when its database fails: worth trying again.
    await settings({ varysConnection: connected, nodeEditor: false });
    const calls = await stubVarys(context, varysUp({ status: 503, body: { detail: 'Database unavailable.' } }));
    await saveGoesThrough(context);

    await openForm(page);
    await saveAndPublish(page);

    await expect(page.getByText(UNREACHABLE)).toBeVisible();
    expect(savesIn(calls)).toHaveLength(1);
    expect(await stored(context, 'varysQueue')).toHaveLength(1);
    expect((await trustedConnection(context, extensionId) as any).expired).toBeUndefined();
  });

  test('the site list is asked for once a day, not once a save', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    const calls = await stubVarys(context, varysUp());
    await saveGoesThrough(context);

    await openForm(page);
    // The panel asks for the list as the form opens: the save then finds it cached.
    await panelHasAsked(context, calls);
    await saveAndPublish(page);
    await expect.poll(() => savesIn(calls).length).toBe(1);

    await openForm(page);
    await saveAndPublish(page, { 'metatags[und][description][value]': 'A second, clearer description.' });
    await expect.poll(() => savesIn(calls).length).toBe(2);

    expect(calls.filter(c => c.path === '/api/extension/connection')).toHaveLength(1);
  });

  test('a queued save Varys refuses for itself does not hold up the ones behind it', async ({ page, context, settings }) => {
    const queued = (page_url: string, ago: number) => ({
      request: {
        page_url, node_id: null, content_type: 'news', button: 'publish', body_change_ratio: 0,
        before: null, after: { title: page_url },
      },
      queuedAt: Date.now() - ago,
      email: EMAIL,
    });
    await settings({
      varysConnection: connected,
      nodeEditor: false,
      varysQueue: [queued(`${HOST}/news/refused`, 120_000), queued(`${HOST}/news/older`, 60_000)],
    });
    const calls = await stubVarys(context, call => call.path === '/api/extension/saves' && call.body?.page_url === `${HOST}/news/refused`
      ? { status: 404, body: { detail: 'Not Found' } }
      : varysUp()(call));
    await saveGoesThrough(context);

    await openForm(page);
    await saveAndPublish(page);

    await expect.poll(() => savesIn(calls).length).toBe(3);
    expect(savesIn(calls).map(c => c.body.page_url)).toEqual([`${HOST}/news/refused`, `${HOST}/news/older`, PUBLIC]);
    // The refused one stays (the queue's own limits bound it); the one behind it went.
    await expect.poll(async () => ((await stored(context, 'varysQueue') ?? []) as any[]).map(e => e.request.page_url))
      .toEqual([`${HOST}/news/refused`]);
  });

  test('a save that lands on the login page is not sent, and the form keeps its original before', async ({ page, context, settings }) => {
    /**
     * Drupal's session expired while the form was open, so Save went to the login page. The
     * save did not happen: nothing is sent, and the person logs in and saves again, measured
     * against the page as it was.
     */
    await settings({ varysConnection: connected, nodeEditor: false });
    const calls = await stubVarys(context, varysUp());
    const login = `${HOST}/user/login?destination=node/23110/edit`;
    let attempts = 0;
    await context.route(FORM, route => {
      if (route.request().method() !== 'POST') return route.fallback();
      attempts++;
      return route.fulfill({
        status: 200, contentType: 'text/html',
        body: attempts > 1 ? publicPage : `<!doctype html><html><head><title>Log in</title>
          <script>history.replaceState(null, '', ${JSON.stringify(login)});</script></head><body>Log in</body></html>`,
      });
    });

    await openForm(page);
    await expect.poll(async () => (await sessionKeys(context)).some(k => k.startsWith('varysForm:'))).toBe(true);
    const opened = await panelHasAsked(context, calls);
    await saveAndPublish(page, { 'title_field[und][0][value]': 'Lost to the login page' });
    expect(page.url()).toBe(login);

    // The save is let go, and the form's record is kept for the next try.
    await expect.poll(async () => (await sessionKeys(context)).filter(k => k.startsWith('varysPending:'))).toEqual([]);
    expect((await sessionKeys(context)).some(k => k.startsWith('varysForm:'))).toBe(true);
    await page.waitForTimeout(500);
    // Exactly nothing: the login page is not a form, so no panel asks anything there either.
    expect(calls.slice(opened)).toEqual([]);

    await openForm(page);
    await saveAndPublish(page, { 'title_field[und][0][value]': 'Saved after logging in' });
    await expect.poll(() => savesIn(calls).length).toBe(1);
    const [save] = savesIn(calls);
    expect(save.body.before.title).toBe('');
    expect(save.body.after.title).toBe('Saved after logging in');
  });

  test('Disconnect forgets the saves the worker was following', async ({ page, context, settings, extensionId }) => {
    await settings({ varysConnection: connected });
    await stubVarys(context, varysUp());
    await worker(context).evaluate(() => chrome.storage.session.set({
      'varysPending:4242': { tabId: 4242, formPath: '/node/5/edit' },
      'varysForm:4242': { origin: 'https://www.cuimc.columbia.edu', formPath: '/node/5/edit' },
    }));

    await page.goto(`chrome-extension://${extensionId}/index.html`);
    await page.getByRole('button', { name: 'Disconnect' }).click();
    await expect(page.getByRole('button', { name: 'Connect to Varys' })).toBeVisible();

    expect((await sessionKeys(context)).filter(k => k.startsWith('varysPending:') || k.startsWith('varysForm:'))).toEqual([]);
  });

  test('a save followed under one person\'s connection is never sent under another\'s', async ({ page, context, settings }) => {
    /**
     * Someone else saved in this browser and the save was still being followed (its tab
     * closed mid-save, say) when they disconnected and this person connected. However it
     * survived, it is dropped, never posted with this person's key.
     */
    await settings({ varysConnection: connected, nodeEditor: false });
    const calls = await stubVarys(context, varysUp());
    await worker(context).evaluate(([form, pub]) => chrome.storage.session.set({
      'varysPending:4242': {
        tabId: 4242, formPath: '/node/23110/edit', formUrl: form, submittedAt: Date.now() - 120_000,
        email: 'someone.else@cumc.columbia.edu', loadingSeen: false,
        payload: {
          pageUrl: pub, nodeId: '23110', contentType: 'list', button: 'publish', isNew: false,
          before: null, after: { title: 'Theirs' }, bodyChangeRatio: 0,
        },
      },
    }), [FORM, PUBLIC] as const);

    // Opening a form is when the worker sends what has waited too long.
    await openForm(page);
    await expect.poll(async () => (await sessionKeys(context)).includes('varysPending:4242')).toBe(false);
    await page.waitForTimeout(500);
    expect(savesIn(calls)).toEqual([]);
  });
});

test.describe('Varys suggestions: worker', () => {
  const KEY = 'vxk_' + 'a'.repeat(43);
  const EMAIL = 'x@cumc.columbia.edu';
  const connected = { key: KEY, email: EMAIL, connectedAt: '2026-10-22T12:00:00.000Z' };
  const SITES = { email: EMAIL, user_id: '00000000-0000-0000-0000-000000000001', sites: ['cuimc.columbia.edu'] };
  /** The page being edited, by its public address: what the panel asks Varys about. */
  const PAGE = 'https://www.cuimc.columbia.edu/heart-failure';
  /** A form with a rich editor on it, in a tab no panel runs in (see WORKER_TAB). */
  const EDITOR_FORM = WORKER_TAB;
  const BODY = 'edit-body-value';
  const HEADING = '<h2>Myths about Down syndrome</h2>';

  const NOT_CONNECTED = "This browser isn't connected to Varys any more, so nothing changed.";
  const EXPIRED = 'Your Varys connection has expired. Reconnect from the extension menu.';
  const UNREACHABLE = "Varys couldn't be reached, so nothing changed. Try again in a moment.";

  const READY = {
    status: 'ready',
    made_at: '2026-10-21T09:30:00Z',
    clinical_review_note: 'Check the 30% figure with the clinic before this goes live.',
    current: { meta_title: 'Heart failure', meta_description: null, h1: 'Heart failure', h2s: ['Overview'] },
    suggested: {
      meta_title: 'Heart failure: symptoms and treatment | CUIMC',
      meta_description: 'Learn what heart failure is and how our specialists treat it.',
      h1: 'Heart failure',
      h2s: ['Overview', 'Myths about heart failure'],
    },
    named_doctors: ['Jacqueline L Steele, MD'],
  };

  /** Varys as it is when all is well: it tracks this site, and answers the one `suggestions` says. */
  const varysUp = (suggestions: VarysAnswer = { status: 200, body: { status: 'none' } }) =>
    (call: VarysCall): VarysAnswer => {
      if (call.path === '/api/extension/connection') return { status: 200, body: SITES };
      if (call.path.startsWith('/api/extension/suggestions')) return suggestions;
      return { status: 404, body: { detail: 'Not Found' } };
    };

  const suggestionsIn = (calls: VarysCall[]) => calls.filter(c => c.path.startsWith('/api/extension/suggestions'));
  const worker = (context: BrowserContext) => context.serviceWorkers()[0];

  const openEditor = async (page: Page) => {
    await page.goto(EDITOR_FORM);
    await expect(page.locator(`#${BODY}`)).toHaveCount(1);
  };

  test('whether a site is tracked is answered from the list, and no page address goes to Varys', async ({ page, context, extensionId, settings }) => {
    // Ruling R19: the panel asks this before it reads anything of the page.
    await settings({ varysConnection: connected, nodeEditor: false });
    const calls = await stubVarys(context, varysUp());
    await openEditor(page);

    expect(await asContentScript(page, context, extensionId, { type: 'varysSiteTracked', pageUrl: `${HOST}/node/23110` }))
      .toEqual({ tracked: true });
    // Asked from a tab on that site: the worker answers only about the asking tab's own site.
    await page.goto(VAGELOS_WORKER_TAB);
    expect(await asContentScript(page, context, extensionId, { type: 'varysSiteTracked', pageUrl: 'https://vagelos.columbia.edu/node/5' }))
      .toEqual({ tracked: false });
    // The list, fetched once and then cached; it carries no page address.
    expect(calls.map(c => c.path + c.search)).toEqual(['/api/extension/connection']);
  });

  test('a cached list of any age answers whether a site is tracked, without asking Varys', async ({ page, context, extensionId, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    const calls = await stubVarys(context, varysUp());
    await worker(context).evaluate(email => chrome.storage.session.set({
      varysSites: { email, sites: ['cuimc.columbia.edu'], fetchedAt: Date.now() - 2 * 86_400_000 },
    }), EMAIL);
    await openEditor(page);

    expect(await asContentScript(page, context, extensionId, { type: 'varysSiteTracked', pageUrl: `${HOST}/node/23110` }))
      .toEqual({ tracked: true });
    expect(calls).toEqual([]);
  });

  test('with no list to be had, an expired key, or no connection, there is no telling', async ({ page, context, extensionId, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    const calls = await stubVarys(context, () => 'abort');
    await openEditor(page);
    const ask = () => asContentScript(page, context, extensionId, { type: 'varysSiteTracked', pageUrl: `${HOST}/node/23110` });

    expect(await ask()).toEqual({ tracked: null });
    expect(calls.map(c => c.path)).toEqual(['/api/extension/connection']);

    // An expired key: not even a cached list opens the page to a read.
    await worker(context).evaluate(email => chrome.storage.session.set({
      varysSites: { email, sites: ['cuimc.columbia.edu'], fetchedAt: Date.now() },
    }), EMAIL);
    await settings({ varysConnection: { ...connected, expired: true } });
    expect(await ask()).toEqual({ tracked: null });

    await settings({ varysConnection: null });
    expect(await ask()).toEqual({ tracked: null });
    expect(calls).toHaveLength(1);
  });

  test('suggestions are fetched with the page URL and the key', async ({ page, context, extensionId, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    const calls = await stubVarys(context, varysUp());
    await openEditor(page);

    const reply = await asContentScript(page, context, extensionId, { type: 'varysSuggestions', pageUrl: PAGE });

    // An answer with no named_doctors (an older Varys) reaches the panel with none named.
    expect(reply).toEqual({ ok: true, answer: { status: 'none', named_doctors: [] } });
    const [call] = suggestionsIn(calls);
    expect(suggestionsIn(calls)).toHaveLength(1);
    expect(call.method).toBe('GET');
    expect(call.path).toBe('/api/extension/suggestions');
    expect(call.search).toBe('?page_url=' + encodeURIComponent(PAGE));
    expect(call.authorization).toBe(`Bearer ${KEY}`);
  });

  test('a ready answer reaches the panel whole', async ({ page, context, extensionId, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    await stubVarys(context, varysUp({ status: 200, body: READY }));
    await openEditor(page);

    expect(await asContentScript(page, context, extensionId, { type: 'varysSuggestions', pageUrl: PAGE }))
      .toEqual({ ok: true, answer: READY });
  });

  test('a ready answer with no made_at time still reaches the panel', async ({ page, context, extensionId, settings }) => {
    // Varys builds made_at from a blueprint's generated_at, which can be null.
    const noTime = { ...READY, made_at: null };
    await settings({ varysConnection: connected, nodeEditor: false });
    await stubVarys(context, varysUp({ status: 200, body: noTime }));
    await openEditor(page);

    expect(await asContentScript(page, context, extensionId, { type: 'varysSuggestions', pageUrl: PAGE }))
      .toEqual({ ok: true, answer: noTime });
  });

  test('a ready answer from an older Varys, with no named_doctors, reaches the panel with none named', async ({ page, context, extensionId, settings }) => {
    const { named_doctors, ...older } = READY;
    void named_doctors;
    await settings({ varysConnection: connected, nodeEditor: false });
    await stubVarys(context, varysUp({ status: 200, body: older }));
    await openEditor(page);

    expect(await asContentScript(page, context, extensionId, { type: 'varysSuggestions', pageUrl: PAGE }))
      .toEqual({ ok: true, answer: { ...older, named_doctors: [] } });
  });

  test('asking Varys to make them posts the page URL, and says it is generating', async ({ page, context, extensionId, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    const calls = await stubVarys(context, varysUp({ status: 200, body: { status: 'generating' } }));
    await openEditor(page);

    const reply = await asContentScript(page, context, extensionId, { type: 'varysGenerateSuggestions', pageUrl: PAGE });

    expect(reply).toEqual({ ok: true, answer: { status: 'generating' } });
    const [call] = suggestionsIn(calls);
    expect(suggestionsIn(calls)).toHaveLength(1);
    expect(call.method).toBe('POST');
    expect(call.path).toBe('/api/extension/suggestions/generate');
    expect(call.body).toEqual({ page_url: PAGE });
    expect(call.authorization).toBe(`Bearer ${KEY}`);
  });

  test('generate waits longer than the usual 15 seconds for Varys to read the page', async ({ page, context, extensionId, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    await stubVarys(context, async call => {
      if (call.path !== '/api/extension/suggestions/generate') return varysUp()(call);
      // Varys reads the page before it answers 202, and on a cache miss that has outlasted 15 s.
      await new Promise(resolve => setTimeout(resolve, 16_500));
      return { status: 202, body: { status: 'generating' } };
    });
    await openEditor(page);

    expect(await asContentScript(page, context, extensionId, { type: 'varysGenerateSuggestions', pageUrl: PAGE }))
      .toEqual({ ok: true, answer: { status: 'generating' } });
  });

  test('an untracked host sends nothing', async ({ page, context, extensionId, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    const calls = await stubVarys(context, varysUp());
    // A tab on the untracked host itself: the worker answers only about the asking tab's site.
    await page.goto(VAGELOS_WORKER_TAB);
    await expect(page.locator(`#${BODY}`)).toHaveCount(1);

    for (const type of ['varysSuggestions', 'varysGenerateSuggestions']) {
      expect(await asContentScript(page, context, extensionId, { type, pageUrl: 'https://vagelos.columbia.edu/heart-failure' }))
        .toEqual({ ok: true, answer: { status: 'not_tracked' } });
    }
    expect(suggestionsIn(calls)).toEqual([]);
  });

  test('with no list of tracked sites to check against, nothing is sent about the page', async ({ page, context, extensionId, settings }) => {
    // Varys cannot be asked which sites it tracks and nothing is cached, so the page's address
    // must not leave the browser: a suggestions request is passive, and the next form open retries.
    await settings({ varysConnection: connected, nodeEditor: false });
    const calls = await stubVarys(context, call => call.path === '/api/extension/connection'
      ? { status: 503, body: { detail: 'Database unavailable.' } }
      : varysUp()(call));
    await openEditor(page);

    for (const type of ['varysSuggestions', 'varysGenerateSuggestions']) {
      expect(await asContentScript(page, context, extensionId, { type, pageUrl: PAGE }))
        .toEqual({ ok: false, reason: 'unreachable', message: UNREACHABLE });
    }
    expect(suggestionsIn(calls)).toEqual([]);
    // Varys was not refused, so the key is not in doubt.
    const stored = { varysConnection: await trustedConnection(context, extensionId) as any };
    expect(stored.varysConnection.expired).toBeUndefined();
  });

  test('a 401 marks the connection expired', async ({ page, context, extensionId, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    await stubVarys(context, varysUp({ status: 401, body: { detail: 'This key has expired.' } }));
    await openEditor(page);

    const reply = await asContentScript(page, context, extensionId, { type: 'varysSuggestions', pageUrl: PAGE });

    expect(reply).toEqual({ ok: false, reason: 'expired', message: EXPIRED });
    const stored = { varysConnection: await trustedConnection(context, extensionId) as any };
    expect(stored.varysConnection.expired).toBe(true);
  });

  test('a 401 on the list of sites marks it expired too, before anything is asked about the page', async ({ page, context, extensionId, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    const calls = await stubVarys(context, () => ({ status: 401, body: { detail: 'This key has expired.' } }));
    await openEditor(page);

    const reply = await asContentScript(page, context, extensionId, { type: 'varysSuggestions', pageUrl: PAGE });

    expect(reply).toEqual({ ok: false, reason: 'expired', message: EXPIRED });
    expect(suggestionsIn(calls)).toEqual([]);
    const stored = { varysConnection: await trustedConnection(context, extensionId) as any };
    expect(stored.varysConnection.expired).toBe(true);
  });

  test('an already expired connection is not asked', async ({ page, context, extensionId, settings }) => {
    await settings({ varysConnection: { ...connected, expired: true }, nodeEditor: false });
    const calls = await stubVarys(context, varysUp());
    await openEditor(page);

    expect(await asContentScript(page, context, extensionId, { type: 'varysSuggestions', pageUrl: PAGE }))
      .toEqual({ ok: false, reason: 'expired', message: EXPIRED });
    expect(calls).toEqual([]);
  });

  /** The list of sites Varys last gave this person, two days old: a dead key never refreshes it. */
  const lastList = (context: BrowserContext, sites: string[]) => worker(context).evaluate(([email, list]) =>
    chrome.storage.session.set({ varysSites: { email, sites: list, fetchedAt: Date.now() - 2 * 86_400_000 } }),
  [EMAIL, sites] as const);

  test('an expired key on a site the last list does not track answers not tracked, and asks nothing', async ({ page, context, extensionId, settings }) => {
    // Ruling R11: as for a save, the last list says what is not tracked when the key cannot ask.
    await settings({ varysConnection: { ...connected, expired: true }, nodeEditor: false });
    const calls = await stubVarys(context, varysUp());
    await lastList(context, ['nursing.columbia.edu']);
    await openEditor(page);

    for (const type of ['varysSuggestions', 'varysGenerateSuggestions']) {
      expect(await asContentScript(page, context, extensionId, { type, pageUrl: PAGE }))
        .toEqual({ ok: true, answer: { status: 'not_tracked' } });
    }
    expect(calls).toEqual([]);
  });

  test('an expired key on a site the last list tracks is expired, and asks nothing', async ({ page, context, extensionId, settings }) => {
    await settings({ varysConnection: { ...connected, expired: true }, nodeEditor: false });
    const calls = await stubVarys(context, varysUp());
    await lastList(context, ['cuimc.columbia.edu']);
    await openEditor(page);

    expect(await asContentScript(page, context, extensionId, { type: 'varysSuggestions', pageUrl: PAGE }))
      .toEqual({ ok: false, reason: 'expired', message: EXPIRED });
    expect(calls).toEqual([]);
  });

  test('a 401 on the list of sites, with an old list that lacks the site, answers not tracked', async ({ page, context, extensionId, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    const calls = await stubVarys(context, () => ({ status: 401, body: { detail: 'This key has expired.' } }));
    // Old enough that the worker asks Varys for a fresh one first.
    await lastList(context, ['nursing.columbia.edu']);
    await openEditor(page);

    expect(await asContentScript(page, context, extensionId, { type: 'varysSuggestions', pageUrl: PAGE }))
      .toEqual({ ok: true, answer: { status: 'not_tracked' } });
    expect(suggestionsIn(calls)).toEqual([]);
    const stored = { varysConnection: await trustedConnection(context, extensionId) as any };
    expect(stored.varysConnection.expired).toBe(true);
  });

  test('when Varys cannot give a fresh list, an old one still says not tracked', async ({ page, context, extensionId, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    const calls = await stubVarys(context, call => call.path === '/api/extension/connection'
      ? { status: 503, body: { detail: 'Database unavailable.' } }
      : varysUp()(call));
    await lastList(context, ['nursing.columbia.edu']);
    await openEditor(page);

    expect(await asContentScript(page, context, extensionId, { type: 'varysSuggestions', pageUrl: PAGE }))
      .toEqual({ ok: true, answer: { status: 'not_tracked' } });
    expect(suggestionsIn(calls)).toEqual([]);
  });

  test('a browser that is not connected is not asked either', async ({ page, context, extensionId, settings }) => {
    await settings({ nodeEditor: false });
    const calls = await stubVarys(context, varysUp());
    await openEditor(page);

    expect(await asContentScript(page, context, extensionId, { type: 'varysSuggestions', pageUrl: PAGE }))
      .toEqual({ ok: false, reason: 'not_connected', message: NOT_CONNECTED });
    expect(calls).toEqual([]);
  });

  test('no answer from Varys is unreachable, and the key is not in doubt', async ({ page, context, extensionId, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    await stubVarys(context, call => call.path === '/api/extension/connection'
      ? { status: 200, body: SITES }
      : 'abort');
    await openEditor(page);

    expect(await asContentScript(page, context, extensionId, { type: 'varysSuggestions', pageUrl: PAGE }))
      .toEqual({ ok: false, reason: 'unreachable', message: UNREACHABLE });
    const stored = { varysConnection: await trustedConnection(context, extensionId) as any };
    expect(stored.varysConnection.expired).toBeUndefined();
  });

  test('an answer that is not one of Varys\'s shapes is an error, not something for the panel to guess at', async ({ page, context, extensionId, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    await stubVarys(context, varysUp({ status: 200, body: { status: 'ready', made_at: '2026-10-21T09:30:00Z' } }));
    await openEditor(page);

    const reply = await asContentScript(page, context, extensionId, { type: 'varysSuggestions', pageUrl: PAGE }) as
      { ok: boolean; reason?: string };
    expect(reply).toMatchObject({ ok: false, reason: 'error' });
  });

  test('insert without a selection reports no-cursor', async ({ page, context, extensionId, settings }) => {
    await settings({ nodeEditor: false });
    await openEditor(page);
    // The editor as it is before anyone has clicked in the body: no ranges.
    await page.evaluate(id => {
      (window as any).CKEDITOR.instances[id].getSelection = () => ({ getRanges: () => [] });
    }, BODY);

    const reply = await asContentScript(page, context, extensionId,
      { type: 'insertRichEditorHtml', elementId: BODY, html: HEADING });

    expect(reply).toEqual({ ok: false, result: 'no-cursor' });
    expect(await page.evaluate(() => (window as any).__inserted)).toEqual([]);
    expect(await page.locator(`#${BODY}`).inputValue()).toBe('Original body text.');
  });

  test('insert at cursor inserts the heading', async ({ page, context, extensionId, settings }) => {
    await settings({ nodeEditor: false });
    await openEditor(page);

    const reply = await asContentScript(page, context, extensionId,
      { type: 'insertRichEditorHtml', elementId: BODY, html: HEADING });

    expect(reply).toEqual({ ok: true, result: 'inserted' });
    expect(await page.evaluate(() => (window as any).__inserted)).toEqual([HEADING]);
    // updateElement() ran, so the textarea the form submits carries it too.
    expect(await page.locator(`#${BODY}`).inputValue()).toContain(HEADING);
  });

  test('insert into an editor that is not there reports no-editor', async ({ page, context, extensionId, settings }) => {
    await settings({ nodeEditor: false });
    await openEditor(page);

    const reply = await asContentScript(page, context, extensionId,
      { type: 'insertRichEditorHtml', elementId: 'edit-nothing-here', html: HEADING });

    expect(reply).toEqual({ ok: false, result: 'no-editor' });
    expect(await page.evaluate(() => (window as any).__inserted)).toEqual([]);
  });
});

test.describe('Varys page requests: only about the asking tab\'s own site', () => {
  const KEY = 'vxk_' + 'a'.repeat(43);
  const EMAIL = 'x@cumc.columbia.edu';
  const connected = { key: KEY, email: EMAIL, connectedAt: '2026-10-30T12:00:00.000Z' };
  const SITES = { email: EMAIL, user_id: '00000000-0000-0000-0000-000000000001', sites: ['cuimc.columbia.edu'] };
  /** A page on the tracked site, asked about from wherever the test puts the tab. */
  const TRACKED_PAGE = `${HOST}/heart-failure`;

  const varysUp = (call: VarysCall): VarysAnswer => {
    if (call.path === '/api/extension/connection') return { status: 200, body: SITES };
    if (call.path.startsWith('/api/extension/suggestions')) return { status: 200, body: { status: 'none' } };
    if (call.path === '/api/extension/drafts') return { status: 200, body: { status: 'ok', drafts: [] } };
    return { status: 404, body: { detail: 'Not Found' } };
  };
  const pageRequestsIn = (calls: VarysCall[]) => calls.filter(c =>
    c.path.startsWith('/api/extension/suggestions') || c.path.startsWith('/api/extension/drafts'));

  const ask = (page: Page, context: BrowserContext, extensionId: string) => Promise.all([
    asContentScript(page, context, extensionId, { type: 'varysSiteTracked', pageUrl: TRACKED_PAGE }),
    asContentScript(page, context, extensionId, { type: 'varysSuggestions', pageUrl: TRACKED_PAGE }),
    asContentScript(page, context, extensionId, { type: 'varysGenerateSuggestions', pageUrl: TRACKED_PAGE }),
    asContentScript(page, context, extensionId, { type: 'varysDrafts', pageUrl: `${HOST}/` }),
    asContentScript(page, context, extensionId, { type: 'varysDraft', pageUrl: `${HOST}/`, id: 'job-1' }),
  ]);

  test('a page request about another site than the tab\'s is refused, and nothing reaches Varys', async ({ page, context, extensionId, settings }) => {
    /**
     * A content script taken over in one tab must not be able to ask Varys about another site's
     * pages, or be handed that site's drafts. The worker judges the request against the tab that
     * sent it, not against the address the message names.
     */
    await settings({ varysConnection: connected, nodeEditor: false });
    const calls = await stubVarys(context, varysUp);
    await page.goto(VAGELOS_WORKER_TAB);
    await expect(page.locator('#edit-body-value')).toHaveCount(1);

    const notTracked = { ok: true, answer: { status: 'not_tracked' } };
    expect(await ask(page, context, extensionId))
      .toEqual([{ tracked: false }, notTracked, notTracked, notTracked, notTracked]);
    expect(pageRequestsIn(calls)).toEqual([]);
  });

  test('the same requests from a tab on that site are answered', async ({ page, context, extensionId, settings }) => {
    // The control for the test above: the refusal is about the tab, not about the requests.
    await settings({ varysConnection: connected, nodeEditor: false });
    const calls = await stubVarys(context, varysUp);
    await page.goto(WORKER_TAB);
    await expect(page.locator('#edit-body-value')).toHaveCount(1);

    const [tracked] = await ask(page, context, extensionId);
    expect(tracked).toEqual({ tracked: true });
    expect(pageRequestsIn(calls).length).toBeGreaterThan(0);
  });
});

test.describe('Varys drafts: worker', () => {
  const KEY = 'vxk_' + 'a'.repeat(43);
  const EMAIL = 'x@cumc.columbia.edu';
  const connected = { key: KEY, email: EMAIL, connectedAt: '2026-10-23T12:00:00.000Z' };
  const SITES = { email: EMAIL, user_id: '00000000-0000-0000-0000-000000000001', sites: ['cuimc.columbia.edu'] };
  /** A form with a rich editor on it, in a tab no panel runs in (see WORKER_TAB). */
  const EDITOR_FORM = WORKER_TAB;
  const BODY = 'edit-body-value';
  /** What the panel sends on an add form: the form's origin, nothing of the page. */
  const ADD_URL = `${HOST}/`;
  /** The callout the Overview box is written in, as the editor's own rule spells it. */
  const CALLOUT_RULE = 'aside(ck-callout,ck-callout--background-sky,ck-callout--center)[aria-labelledby]';

  const NOT_CONNECTED = "This browser isn't connected to Varys any more, so nothing changed.";
  const EXPIRED = 'Your Varys connection has expired. Reconnect from the extension menu.';
  const UNREACHABLE = "Varys couldn't be reached, so nothing changed. Try again in a moment.";

  const SUMMARY = { id: 'job-1', title: 'Heart failure explained', made_at: '2026-10-23T10:00:00+00:00' };
  const LIST = { status: 'ok', drafts: [SUMMARY, { id: 'job-2', title: 'Asthma in adults', made_at: '2026-10-22T08:00:00+00:00' }] };
  const READY = {
    status: 'ready',
    id: 'job-1',
    title: 'Heart failure: what to know',
    label: 'Heart failure explained',
    made_at: '2026-10-23T10:00:00+00:00',
    body_html: '<h2>Symptoms</h2><p>Shortness of breath.</p>',
    overview_bullets: ['What heart failure is', 'How it is treated'],
    summary: 'A short summary.',
    meta_title: 'Heart failure | CUIMC',
    doctors: [{ name: 'Jane Roe', status: 'matched', full_name: 'Jane Q. Roe, MD', source: 'quoted', exact: true }],
    dropped: { tables: 1, images: 2 },
    counts: { words: 850, headings: 4, lists: 2, links: 3 },
  };

  /** Varys as it is when all is well: it tracks this site, and answers the list and the draft as given. */
  const varysUp = (
    drafts: VarysAnswer = { status: 200, body: LIST },
    draft: VarysAnswer = { status: 200, body: READY },
  ) => (call: VarysCall): VarysAnswer => {
    if (call.path === '/api/extension/connection') return { status: 200, body: SITES };
    if (call.path === '/api/extension/drafts') return drafts;
    if (call.path.startsWith('/api/extension/drafts/')) return draft;
    return { status: 404, body: { detail: 'Not Found' } };
  };

  const draftsIn = (calls: VarysCall[]) => calls.filter(c => c.path.startsWith('/api/extension/drafts'));
  const worker = (context: BrowserContext) => context.serviceWorkers()[0];
  const TYPES = ['varysDrafts', 'varysDraft'] as const;
  /** The request the panel sends for either message: the draft's takes an id as well. */
  const request = (type: typeof TYPES[number], pageUrl: string = ADD_URL) =>
    type === 'varysDraft' ? { type, pageUrl, id: 'job-1' } : { type, pageUrl };

  const openEditor = async (page: Page) => {
    await page.goto(EDITOR_FORM);
    await expect(page.locator(`#${BODY}`)).toHaveCount(1);
  };

  /** The list of sites Varys last gave this person, two days old: a dead key never refreshes it. */
  const lastList = (context: BrowserContext, sites: string[]) => worker(context).evaluate(([email, list]) =>
    chrome.storage.session.set({ varysSites: { email, sites: list, fetchedAt: Date.now() - 2 * 86_400_000 } }),
  [EMAIL, sites] as const);

  test('the list is fetched with the form\'s origin and the key', async ({ page, context, extensionId, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    const calls = await stubVarys(context, varysUp());
    await openEditor(page);

    const reply = await asContentScript(page, context, extensionId, { type: 'varysDrafts', pageUrl: ADD_URL });

    expect(reply).toEqual({ ok: true, answer: LIST });
    const [call] = draftsIn(calls);
    expect(draftsIn(calls)).toHaveLength(1);
    expect(call.method).toBe('GET');
    expect(call.path).toBe('/api/extension/drafts');
    expect(call.search).toBe('?page_url=' + encodeURIComponent(ADD_URL));
    expect(call.authorization).toBe(`Bearer ${KEY}`);
  });

  test('an empty list is an answer', async ({ page, context, extensionId, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    await stubVarys(context, varysUp({ status: 200, body: { status: 'ok', drafts: [] } }));
    await openEditor(page);

    expect(await asContentScript(page, context, extensionId, { type: 'varysDrafts', pageUrl: ADD_URL }))
      .toEqual({ ok: true, answer: { status: 'ok', drafts: [] } });
  });

  test('a draft is fetched by its job id, in the path and encoded, with the form\'s origin', async ({ page, context, extensionId, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    const calls = await stubVarys(context, varysUp());
    await openEditor(page);

    const reply = await asContentScript(page, context, extensionId,
      { type: 'varysDraft', pageUrl: ADD_URL, id: 'job/1 a?b' });

    expect(reply).toEqual({ ok: true, answer: READY });
    const [call] = draftsIn(calls);
    expect(draftsIn(calls)).toHaveLength(1);
    expect(call.method).toBe('GET');
    expect(call.path).toBe('/api/extension/drafts/job%2F1%20a%3Fb');
    expect(call.search).toBe('?page_url=' + encodeURIComponent(ADD_URL));
    expect(call.authorization).toBe(`Bearer ${KEY}`);
  });

  test('a draft with no confirmed title and no doctors reaches the panel with those as null', async ({ page, context, extensionId, settings }) => {
    const bare = { ...READY, title: null, summary: null, meta_title: null, doctors: null };
    await settings({ varysConnection: connected, nodeEditor: false });
    await stubVarys(context, varysUp(undefined, { status: 200, body: bare }));
    await openEditor(page);

    expect(await asContentScript(page, context, extensionId, request('varysDraft')))
      .toEqual({ ok: true, answer: bare });
  });

  test('an untracked host sends nothing about its drafts', async ({ page, context, extensionId, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    const calls = await stubVarys(context, varysUp());
    // A tab on the untracked host itself: the worker answers only about the asking tab's site.
    await page.goto(VAGELOS_WORKER_TAB);
    await expect(page.locator(`#${BODY}`)).toHaveCount(1);

    for (const type of TYPES) {
      expect(await asContentScript(page, context, extensionId, request(type, 'https://vagelos.columbia.edu/')))
        .toEqual({ ok: true, answer: { status: 'not_tracked' } });
    }
    expect(draftsIn(calls)).toEqual([]);
  });

  test('a draft or a list Varys itself calls not tracked reaches the panel as that', async ({ page, context, extensionId, settings }) => {
    // The list Varys gave can be a day old; its answer for the page is the later word.
    await settings({ varysConnection: connected, nodeEditor: false });
    await stubVarys(context, varysUp({ status: 200, body: { status: 'not_tracked' } }, { status: 200, body: { status: 'not_tracked' } }));
    await openEditor(page);

    for (const type of TYPES) {
      expect(await asContentScript(page, context, extensionId, request(type)))
        .toEqual({ ok: true, answer: { status: 'not_tracked' } });
    }
  });

  test('with no list of tracked sites to check against, nothing is sent about the form', async ({ page, context, extensionId, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    const calls = await stubVarys(context, call => call.path === '/api/extension/connection'
      ? { status: 503, body: { detail: 'Database unavailable.' } }
      : varysUp()(call));
    await openEditor(page);

    for (const type of TYPES) {
      expect(await asContentScript(page, context, extensionId, request(type)))
        .toEqual({ ok: false, reason: 'unreachable', message: UNREACHABLE });
    }
    expect(draftsIn(calls)).toEqual([]);
    // Varys was not refused, so the key is not in doubt.
    const stored = { varysConnection: await trustedConnection(context, extensionId) as any };
    expect(stored.varysConnection.expired).toBeUndefined();
  });

  test('a browser that is not connected sends nothing', async ({ page, context, extensionId, settings }) => {
    await settings({ nodeEditor: false });
    const calls = await stubVarys(context, varysUp());
    await openEditor(page);

    for (const type of TYPES) {
      expect(await asContentScript(page, context, extensionId, request(type)))
        .toEqual({ ok: false, reason: 'not_connected', message: NOT_CONNECTED });
    }
    expect(calls).toEqual([]);
  });

  test('an already expired connection sends nothing', async ({ page, context, extensionId, settings }) => {
    await settings({ varysConnection: { ...connected, expired: true }, nodeEditor: false });
    const calls = await stubVarys(context, varysUp());
    await openEditor(page);

    for (const type of TYPES) {
      expect(await asContentScript(page, context, extensionId, request(type)))
        .toEqual({ ok: false, reason: 'expired', message: EXPIRED });
    }
    expect(calls).toEqual([]);
  });

  test('an expired key on a site the last list does not track answers not tracked, and asks nothing', async ({ page, context, extensionId, settings }) => {
    await settings({ varysConnection: { ...connected, expired: true }, nodeEditor: false });
    const calls = await stubVarys(context, varysUp());
    await lastList(context, ['nursing.columbia.edu']);
    await openEditor(page);

    for (const type of TYPES) {
      expect(await asContentScript(page, context, extensionId, request(type)))
        .toEqual({ ok: true, answer: { status: 'not_tracked' } });
    }
    expect(calls).toEqual([]);
  });

  for (const type of TYPES) {
    test(`a 401 on ${type} marks the connection expired`, async ({ page, context, extensionId, settings }) => {
      const refused: VarysAnswer = { status: 401, body: { detail: 'This key has expired.' } };
      await settings({ varysConnection: connected, nodeEditor: false });
      await stubVarys(context, varysUp(refused, refused));
      await openEditor(page);

      expect(await asContentScript(page, context, extensionId, request(type)))
        .toEqual({ ok: false, reason: 'expired', message: EXPIRED });
      const stored = { varysConnection: await trustedConnection(context, extensionId) as any };
      expect(stored.varysConnection.expired).toBe(true);
    });
  }

  test('a 401 on the list of sites marks it expired too, before anything is asked about the form', async ({ page, context, extensionId, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    const calls = await stubVarys(context, () => ({ status: 401, body: { detail: 'This key has expired.' } }));
    await openEditor(page);

    for (const type of TYPES) {
      expect(await asContentScript(page, context, extensionId, request(type)))
        .toEqual({ ok: false, reason: 'expired', message: EXPIRED });
    }
    expect(draftsIn(calls)).toEqual([]);
    const stored = { varysConnection: await trustedConnection(context, extensionId) as any };
    expect(stored.varysConnection.expired).toBe(true);
  });

  test('a 404 on one draft is not_found, and the key is not in doubt', async ({ page, context, extensionId, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    await stubVarys(context, varysUp(undefined, { status: 404, body: { detail: "Varys can't find that draft." } }));
    await openEditor(page);

    expect(await asContentScript(page, context, extensionId, request('varysDraft')))
      .toEqual({ ok: false, reason: 'not_found', message: "Varys can't find that draft." });
    const stored = { varysConnection: await trustedConnection(context, extensionId) as any };
    expect(stored.varysConnection.expired).toBeUndefined();
  });

  test('a 404 is not_found in the extension\'s words whatever Varys said, so "Not Found" never reaches the person', async ({ page, context, extensionId, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    // A Varys that predates the route answers {"detail":"Not Found"}; another might send no body at all.
    let draft: VarysAnswer = { status: 404, body: { detail: 'Not Found' } };
    await stubVarys(context, call => call.path.startsWith('/api/extension/drafts/') ? draft : varysUp()(call));
    await openEditor(page);

    expect(await asContentScript(page, context, extensionId, request('varysDraft')))
      .toEqual({ ok: false, reason: 'not_found', message: "Varys can't find that draft." });
    draft = { status: 404 };
    expect(await asContentScript(page, context, extensionId, request('varysDraft')))
      .toEqual({ ok: false, reason: 'not_found', message: "Varys can't find that draft." });
  });

  test('a draft without an id sends nothing, because there is nothing to ask for', async ({ page, context, extensionId, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    const calls = await stubVarys(context, varysUp());
    await openEditor(page);

    for (const id of [undefined, '', 7, null]) {
      expect(await asContentScript(page, context, extensionId, { type: 'varysDraft', pageUrl: ADD_URL, id }))
        .toMatchObject({ ok: false, reason: 'not_found' });
    }
    expect(draftsIn(calls)).toEqual([]);
  });

  test('another status is an error, with Varys\'s own words when it gave any', async ({ page, context, extensionId, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    await stubVarys(context, varysUp(
      { status: 503, body: { detail: 'Database unavailable.' } },
      { status: 400, body: { detail: 'page_url is not a page address.' } },
    ));
    await openEditor(page);

    expect(await asContentScript(page, context, extensionId, request('varysDrafts')))
      .toEqual({ ok: false, reason: 'error', message: 'Database unavailable.' });
    expect(await asContentScript(page, context, extensionId, request('varysDraft')))
      .toEqual({ ok: false, reason: 'error', message: 'page_url is not a page address.' });
    // Neither refused the key.
    const stored = { varysConnection: await trustedConnection(context, extensionId) as any };
    expect(stored.varysConnection.expired).toBeUndefined();
  });

  test('an error with no words of its own says Varys could not be reached', async ({ page, context, extensionId, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    await stubVarys(context, varysUp({ status: 500, body: { detail: [{ msg: 'x' }] } }, { status: 500 }));
    await openEditor(page);

    for (const type of TYPES) {
      expect(await asContentScript(page, context, extensionId, request(type)))
        .toEqual({ ok: false, reason: 'error', message: UNREACHABLE });
    }
  });

  test('no answer from Varys is unreachable, and the key is not in doubt', async ({ page, context, extensionId, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    await stubVarys(context, call => call.path === '/api/extension/connection'
      ? { status: 200, body: SITES }
      : 'abort');
    await openEditor(page);

    for (const type of TYPES) {
      expect(await asContentScript(page, context, extensionId, request(type)))
        .toEqual({ ok: false, reason: 'unreachable', message: UNREACHABLE });
    }
    const stored = { varysConnection: await trustedConnection(context, extensionId) as any };
    expect(stored.varysConnection.expired).toBeUndefined();
  });

  test('an answer that is not one of Varys\'s shapes is an error, not something for the panel to guess at', async ({ page, context, extensionId, settings }) => {
    const { body_html, ...noBody } = READY;
    void body_html;
    await settings({ varysConnection: connected, nodeEditor: false });
    await stubVarys(context, varysUp(
      { status: 200, body: { status: 'ok', drafts: [{ id: 'job-1' }] } },
      { status: 200, body: noBody },
    ));
    await openEditor(page);

    for (const type of TYPES) {
      expect(await asContentScript(page, context, extensionId, request(type)))
        .toEqual({ ok: false, reason: 'error', message: UNREACHABLE });
    }
  });

  test('the editor is asked whether its filter keeps a rule, and says yes only for one it does', async ({ page, context, extensionId, settings }) => {
    await settings({ nodeEditor: false });
    await openEditor(page);
    const ask = (rule: string) =>
      asContentScript(page, context, extensionId, { type: 'richEditorAllows', elementId: BODY, rule });

    expect(await ask('h2')).toEqual({ allowed: true });
    // The page lists only a few tags as allowed, and the callout is not one of them.
    expect(await ask(CALLOUT_RULE)).toEqual({ allowed: false });

    await page.evaluate(rule => (window as any).__ckAllows.push(rule), CALLOUT_RULE);
    expect(await ask(CALLOUT_RULE)).toEqual({ allowed: true });
  });

  test('asking an editor that is not there, or that cannot say, is null and not no', async ({ page, context, extensionId, settings }) => {
    await settings({ nodeEditor: false });
    await openEditor(page);
    const ask = (elementId: string) =>
      asContentScript(page, context, extensionId, { type: 'richEditorAllows', elementId, rule: 'h2' });

    // No CKEditor instance for that field.
    expect(await ask('edit-nothing-here')).toEqual({ allowed: null });

    // An instance with no content filter to ask.
    await page.evaluate(id => { delete (window as any).CKEDITOR.instances[id].filter; }, BODY);
    expect(await ask(BODY)).toEqual({ allowed: null });

    // A filter that fails when asked.
    await page.evaluate(id => {
      (window as any).CKEDITOR.instances[id].filter = { check: () => { throw new Error('no'); } };
    }, BODY);
    expect(await ask(BODY)).toEqual({ allowed: null });

    // A filter that answers with something that is not a yes or a no.
    await page.evaluate(id => {
      (window as any).CKEDITOR.instances[id].filter = { check: () => undefined };
    }, BODY);
    expect(await ask(BODY)).toEqual({ allowed: null });
  });

  test('asking about a rule that is not text is null, and nothing is asked of the editor', async ({ page, context, extensionId, settings }) => {
    await settings({ nodeEditor: false });
    await openEditor(page);
    await page.evaluate(id => {
      (window as any).__asked = 0;
      (window as any).CKEDITOR.instances[id].filter = { check: () => { (window as any).__asked += 1; return true; } };
    }, BODY);

    for (const rule of [undefined, null, 7, '']) {
      expect(await asContentScript(page, context, extensionId, { type: 'richEditorAllows', elementId: BODY, rule }))
        .toEqual({ allowed: null });
    }
    expect(await page.evaluate(() => (window as any).__asked)).toBe(0);
  });
});

test.describe('Varys suggestions: panel', () => {
  const KEY = 'vxk_' + 'a'.repeat(43);
  const EMAIL = 'x@cumc.columbia.edu';
  const connected = { key: KEY, email: EMAIL, connectedAt: '2026-10-22T12:00:00.000Z' };
  const SITES = { email: EMAIL, user_id: '00000000-0000-0000-0000-000000000001', sites: ['cuimc.columbia.edu'] };
  const LOGGED = {
    save_id: 41, edit_id: 7, outcome: 'logged', change_type: 'meta',
    message: 'Logged in Varys as a title and description change.',
  };

  /** The captured List form: title, Summary, the metatags, pathauto ticked over an empty, disabled alias box. */
  const FORM = `${HOST}/node/23110/edit`;
  /** The Specialty form: a CKEditor body whose stub records each insert in window.__inserted. */
  const SPECIALTY = `${HOST}/node/17176/edit`;
  /** The List page's alias, for a test that gives its form a View tab. */
  const ALIAS = '/faculty/our-list';

  const META_TITLE = '[name="metatags[und][title][value]"]';
  const META_DESCRIPTION = '[name="metatags[und][description][value]"]';
  const SUMMARY = '[name="field_summary[und][0][value]"]';
  const TITLE = '[name="title_field[und][0][value]"]';
  const PATHAUTO = '[name="path[pathauto]"]';
  const ALIAS_BOX = '[name="path[alias]"]';

  const HEADER = 'Varys · suggestions for this page';
  const NOT_CRAWLED = "Varys hasn't read this page yet, so it has no suggestions. It reads each site weekly.";
  const NONE = "Varys hasn't written suggestions for this page yet.";
  const GENERATING = 'Varys is writing suggestions. This takes about a minute.';
  const STILL_WRITING = 'Still writing. Check back in a few minutes.';
  const KEEPS_ADDRESS = 'Using this title keeps the current web address.';
  const LET_IT_CHANGE = 'Let the address change instead';
  const NO_ADDRESS = "Varys can't tell this page's current web address, so it won't change the title here. "
    + 'Change it by hand if you need to.';
  const INTO_SUMMARY = 'Goes into Summary, which is also the search description.';
  const INTO_OVERRIDE = 'Goes into the search description field, which overrides Summary on this page.';
  const INTO_OVERRIDE_ONLY = 'Goes into the search description field.';
  const EXPIRED = 'Your Varys connection has expired. Reconnect from the extension menu.';
  const NO_CURSOR = 'Click in the body where the heading should go, then press Insert again.';
  const ERROR = "Varys couldn't answer for this page right now.";
  /** Where the panel remembers an Ask Varys in the tab's sessionStorage, followed by the page's public address. */
  const PENDING_KEY = 'd7-varys-ask:';
  const HEADING = 'Fish & chips <b>';

  const ready = (over: Record<string, unknown> = {}) => ({
    status: 'ready',
    made_at: new Date(Date.now() - 2 * 86_400_000).toISOString(),
    clinical_review_note: null,
    // Varys's `current` keeps the site's suffix and can be stale: the panel never shows it as "Now".
    current: { meta_title: 'Stale title | CUIMC', meta_description: 'Stale description.', h1: 'Stale', h2s: ['Overview'] },
    suggested: {
      meta_title: 'New Search Title',
      meta_description: 'A new description.',
      h1: 'A Better Title',
      h2s: ['Overview', HEADING],
    },
    ...over,
  });

  /** Varys tracking cuimc.columbia.edu and logging saves; `suggestions` answers both suggestion requests. */
  const varys = (suggestions: (call: VarysCall) => VarysAnswer) => (call: VarysCall): VarysAnswer => {
    if (call.path === '/api/extension/connection') return { status: 200, body: SITES };
    if (call.path.startsWith('/api/extension/suggestions')) return suggestions(call);
    if (call.path === '/api/extension/saves') return { status: 200, body: LOGGED };
    return { status: 404, body: { detail: 'Not Found' } };
  };
  const answering = (body: unknown) => varys(() => ({ status: 200, body }));
  const suggestionsIn = (calls: VarysCall[]) => calls.filter(c => c.path.startsWith('/api/extension/suggestions'));
  const generatesIn = (calls: VarysCall[]) => calls.filter(c => c.path === '/api/extension/suggestions/generate');
  const savesIn = (calls: VarysCall[]) => calls.filter(c => c.method === 'POST' && c.path === '/api/extension/saves');

  const panel = (page: Page) => page.locator('[data-varys-panel]');
  const row = (page: Page, name: string) => panel(page).getByRole('group', { name, exact: true });
  const suggestedHeading = (page: Page, text: string) =>
    panel(page).getByRole('list', { name: 'Varys suggests' }).getByRole('listitem').filter({ hasText: text });

  /** The List form, given a View tab carrying the page's alias, or otherwise changed, when a test asks. */
  const serveForm = (context: BrowserContext, opts: { viewTab?: string; edit?: (html: string) => string } = {}) =>
    context.route(FORM, route => {
      if (route.request().method() !== 'GET') return route.fallback();
      let html = read('captured/list-populated.html');
      if (opts.viewTab !== undefined) {
        html = html.replace(/(<body[^>]*>)/, `$1<ul class="tabs primary"><li><a href="${opts.viewTab}">View</a></li>`
          + '<li><a href="/node/23110/edit">Edit</a></li></ul>');
      }
      if (opts.edit) html = opts.edit(html);
      return route.fulfill({ status: 200, contentType: 'text/html', body: html });
    });

  /** Drupal answering a good save: with the public page, without leaving the machine (see publicPage above). */
  const saveLands = (context: BrowserContext, form: string) =>
    context.route(form, route => route.request().method() === 'POST'
      ? route.fulfill({
        status: 200, contentType: 'text/html',
        body: `<!doctype html><html><head><script>history.replaceState(null, '', '/news/foo');</script></head>`
          + '<body><h1>Foo</h1></body></html>',
      })
      : route.fallback());

  /** Listens in the service worker for the messages a content script sends it. */
  const listenInWorker = async (context: BrowserContext) => {
    const [worker] = context.serviceWorkers();
    await worker.evaluate(() => {
      const w = self as unknown as { __seen: unknown[] };
      w.__seen = [];
      chrome.runtime.onMessage.addListener(message => {
        if (message?.type) w.__seen.push(message);
        return false;
      });
    });
    return () => worker.evaluate(() => (self as unknown as { __seen: any[] }).__seen);
  };

  const open = async (page: Page, url = FORM) => {
    await page.goto(url);
    await expect(panel(page)).toHaveCount(1, { timeout: OVERLAY_MOUNT_TIMEOUT });
  };

  /** Types into a native field the way a person does: a new value, and the input event Drupal hears. */
  const typeInto = (page: Page, selector: string, text: string) => page.evaluate(([s, t]) => {
    const el = document.querySelector(s) as HTMLInputElement;
    el.value = t;
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }, [selector, text] as const);

  test('ready suggestions fill the search title, and Undo restores it', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    await stubVarys(context, answering(ready()));
    await open(page);
    const ORIGINAL = await page.inputValue(META_TITLE);

    await expect(panel(page).getByText(HEADER)).toBeVisible();
    await expect(panel(page).getByText('made 2 days ago')).toBeVisible();
    // "Now" is the live field, never Varys's own copy of the page.
    await expect(panel(page).getByText('Stale title | CUIMC')).toHaveCount(0);

    await row(page, 'Search result title').getByRole('button', { name: 'Use' }).click();
    expect(await page.inputValue(META_TITLE)).toBe('New Search Title');
    await expect(row(page, 'Search result title').getByRole('button', { name: 'Use' })).toHaveCount(0);

    await row(page, 'Search result title').getByRole('button', { name: 'Undo' }).click();
    expect(await page.inputValue(META_TITLE)).toBe(ORIGINAL);
    await expect(row(page, 'Search result title').getByRole('button', { name: 'Use' })).toBeVisible();
  });

  test('using the title keeps the address', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    await stubVarys(context, answering(ready()));
    await serveForm(context, { viewTab: ALIAS });
    await open(page);

    await row(page, 'Title').getByRole('button', { name: 'Use' }).click();

    expect(await page.inputValue(TITLE)).toBe('A Better Title');
    expect(await page.isChecked(PATHAUTO)).toBe(false);
    expect(await page.inputValue(ALIAS_BOX)).toBe('faculty/our-list');
    await expect(panel(page).getByText(KEEPS_ADDRESS)).toBeVisible();

    await panel(page).getByRole('button', { name: LET_IT_CHANGE }).click();
    expect(await page.isChecked(PATHAUTO)).toBe(true);
    await expect(panel(page).getByText(KEEPS_ADDRESS)).toHaveCount(0);
  });

  test('a title fill that would lose the address is not offered, and says why', async ({ page, context, settings }) => {
    // No View tab: the page's address is /node/23110, which is not an alias the box can keep.
    await settings({ varysConnection: connected, nodeEditor: false });
    await stubVarys(context, answering(ready()));
    await open(page);

    await expect(row(page, 'Title').getByRole('button', { name: 'Use' })).toBeDisabled();
    await expect(row(page, 'Title').getByText(NO_ADDRESS)).toBeVisible();
    await row(page, 'Title').getByRole('button', { name: 'Use' }).click({ force: true });
    expect(await page.inputValue(TITLE)).toBe('');
    expect(await page.isChecked(PATHAUTO)).toBe(true);
  });

  test('a save after Use sends varys_filled', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    const calls = await stubVarys(context, answering(ready()));
    await saveLands(context, FORM);
    await open(page);
    await expect(page.locator('form.node-form[data-d7-varys-capture]')).toHaveCount(1);

    await row(page, 'Search result title').getByRole('button', { name: 'Use' }).click();
    await Promise.all([
      page.waitForEvent('load'),
      page.evaluate(() => (document.querySelector('#edit-submit-publish') as HTMLElement).click()),
    ]);

    await expect.poll(() => savesIn(calls).length).toBe(1);
    expect(savesIn(calls)[0].body.varys_filled).toEqual(['meta_title']);
    expect(savesIn(calls)[0].body.after.meta_title).toBe('New Search Title');
  });

  test('Undo goes once the person edits the field, and Use comes back', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    await stubVarys(context, answering(ready()));
    await open(page);

    await row(page, 'Search result title').getByRole('button', { name: 'Use' }).click();
    await expect(row(page, 'Search result title').getByRole('button', { name: 'Undo' })).toBeVisible();

    await typeInto(page, META_TITLE, 'Typed by hand');

    await expect(row(page, 'Search result title').getByRole('button', { name: 'Undo' })).toHaveCount(0);
    await expect(row(page, 'Search result title').getByRole('button', { name: 'Use' })).toBeVisible();
    await expect(row(page, 'Search result title').getByText('Typed by hand')).toBeVisible();
    expect(await page.inputValue(META_TITLE)).toBe('Typed by hand');
  });

  test('the description says where it goes, and goes there', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    await stubVarys(context, answering(ready()));
    // The live sites' default: the search description follows Summary.
    await serveForm(context, {
      edit: html => html.replace('name="metatags[und][description][value]" cols="60" rows="2"><',
        'name="metatags[und][description][value]" cols="60" rows="2">[node:summary]<'),
    });
    await open(page);

    await expect(row(page, 'Search result description').getByText(INTO_SUMMARY)).toBeVisible();
    await row(page, 'Search result description').getByRole('button', { name: 'Use' }).click();
    expect(await page.inputValue(SUMMARY)).toBe('A new description.');
    expect(await page.inputValue(META_DESCRIPTION)).toBe('[node:summary]');
  });

  test('an empty search description field is written as the override, and says so', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    await stubVarys(context, answering(ready()));
    await open(page);

    // An empty override overrides nothing yet: it does not claim to.
    await expect(row(page, 'Search result description').getByText(INTO_OVERRIDE_ONLY, { exact: true })).toBeVisible();
    await expect(row(page, 'Search result description').getByText(INTO_OVERRIDE)).toHaveCount(0);
    await row(page, 'Search result description').getByRole('button', { name: 'Use' }).click();
    expect(await page.inputValue(META_DESCRIPTION)).toBe('A new description.');
    expect(await page.inputValue(SUMMARY)).toBe('');
  });

  test('a row with nothing to change has no button', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    const base = ready();
    await stubVarys(context, answering({ ...base, suggested: { ...base.suggested, meta_description: null } }));
    await serveForm(context, {
      edit: html => html.replace('name="title_field[und][0][value]" value=""',
        'name="title_field[und][0][value]" value="A Better Title"'),
    });
    await open(page);

    await expect(row(page, 'Search result title').getByRole('button', { name: 'Use' })).toBeVisible();
    await expect(row(page, 'Title').getByRole('button')).toHaveCount(0);
    await expect(row(page, 'Search result description').getByRole('button')).toHaveCount(0);
  });

  test('a note from clinical review comes first, and no time is claimed when Varys has none', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    await stubVarys(context, answering(ready({
      made_at: null, clinical_review_note: 'Check the 30% figure with the clinic before this goes live.',
    })));
    await open(page);

    await expect(panel(page).getByText('Check the 30% figure with the clinic before this goes live.')).toBeVisible();
    await expect(panel(page).getByText(/\bmade\b/)).toHaveCount(0);
  });

  test('Ask Varys polls until ready', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    let polls = 0;
    const calls = await stubVarys(context, varys(call => {
      if (call.method === 'POST') return { status: 202, body: { status: 'generating' } };
      if (generatesIn(calls).length === 0) return { status: 200, body: { status: 'none' } };
      // Asked: the first poll still finds nothing, which must keep the panel waiting.
      polls++;
      return { status: 200, body: polls < 2 ? { status: 'none' } : ready() };
    }));
    await open(page);

    await expect(panel(page).getByText(NONE)).toBeVisible();
    await panel(page).getByRole('button', { name: 'Ask Varys' }).click();

    await expect(panel(page).getByText(GENERATING)).toBeVisible();
    await expect(panel(page).getByRole('button', { name: 'Ask Varys' })).toBeDisabled();
    await expect(row(page, 'Search result title')).toBeVisible({ timeout: 25_000 });
    expect(generatesIn(calls)).toHaveLength(1);
    expect(generatesIn(calls)[0].body).toEqual({ page_url: `${HOST}/node/23110` });
    expect(polls).toBeGreaterThanOrEqual(2);
  });

  test('Ask Varys still polls when the request to start it gets no answer', async ({ page, context, settings }) => {
    // Varys may have started writing before the answer was lost, so the panel looks anyway.
    await settings({ varysConnection: connected, nodeEditor: false });
    const calls = await stubVarys(context, varys(call => {
      if (call.method === 'POST') return 'abort';
      return { status: 200, body: generatesIn(calls).length === 0 ? { status: 'none' } : ready() };
    }));
    await open(page);

    await panel(page).getByRole('button', { name: 'Ask Varys' }).click();

    await expect(row(page, 'Search result title')).toBeVisible({ timeout: 25_000 });
    expect(generatesIn(calls)).toHaveLength(1);
  });

  test('a reload while Varys is writing goes on waiting, and never asks twice', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    let written = false;
    const calls = await stubVarys(context, varys(call => {
      if (call.method === 'POST') return { status: 202, body: { status: 'generating' } };
      return { status: 200, body: written ? ready() : { status: 'none' } };
    }));
    await open(page);
    await panel(page).getByRole('button', { name: 'Ask Varys' }).click();
    await expect(panel(page).getByText(GENERATING)).toBeVisible();
    await expect.poll(() => generatesIn(calls).length).toBe(1);

    await page.reload();
    await expect(panel(page)).toHaveCount(1, { timeout: OVERLAY_MOUNT_TIMEOUT });
    await expect(panel(page).getByText(GENERATING)).toBeVisible();
    await expect(panel(page).getByRole('button', { name: 'Ask Varys' })).toBeDisabled();

    written = true;
    await expect(row(page, 'Search result title')).toBeVisible({ timeout: 25_000 });
    expect(generatesIn(calls)).toHaveLength(1);
  });

  test('a wait that outlives three minutes ends in Still writing', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    const calls = await stubVarys(context, answering({ status: 'none' }));
    await open(page);
    await expect(panel(page).getByText(NONE)).toBeVisible();

    // An Ask Varys made a little under three minutes ago, in this tab.
    await page.evaluate(key => sessionStorage.setItem(key, String(Date.now() - 178_000)),
      `${PENDING_KEY}${HOST}/node/23110`);
    await page.reload();
    await expect(panel(page)).toHaveCount(1, { timeout: OVERLAY_MOUNT_TIMEOUT });

    await expect(panel(page).getByText(STILL_WRITING)).toBeVisible({ timeout: 20_000 });
    expect(generatesIn(calls)).toEqual([]);
  });

  test('expired connection shows reconnect copy and fills nothing', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    await stubVarys(context, varys(() => ({ status: 401, body: { detail: 'This key has expired.' } })));
    const before = async () => Promise.all([TITLE, META_TITLE, META_DESCRIPTION, SUMMARY].map(s => page.inputValue(s)));
    await page.goto(FORM);
    const values = await before();
    await expect(panel(page)).toHaveCount(1, { timeout: OVERLAY_MOUNT_TIMEOUT });

    await expect(panel(page).getByText(EXPIRED)).toBeVisible();
    await expect(panel(page).getByRole('button', { name: 'Use' })).toHaveCount(0);
    expect(await before()).toEqual(values);
  });

  test('not crawled says so in words', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    await stubVarys(context, answering({ status: 'not_crawled' }));
    await open(page);

    await expect(panel(page).getByText(NOT_CRAWLED)).toBeVisible();
    await expect(panel(page).getByRole('button', { name: 'Ask Varys' })).toHaveCount(0);
  });

  test('untracked host shows no panel', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    const calls = await stubVarys(context, answering(ready()));
    const seen = await listenInWorker(context);

    await page.goto('https://vagelos.columbia.edu/node/23110/edit');
    // The panel asked, and was told the site is not one Varys tracks.
    await expect.poll(async () => (await seen()).some(m => m.type === 'varysSuggestions')).toBe(true);
    await page.waitForTimeout(1000);

    await expect(panel(page)).toHaveCount(0);
    expect(suggestionsIn(calls)).toEqual([]);
  });

  const worker = (context: BrowserContext) => context.serviceWorkers()[0];
  /** The list of sites Varys last gave this person, two days old: a dead key never refreshes it. */
  const lastList = (context: BrowserContext, sites: string[]) => worker(context).evaluate(([email, list]) =>
    chrome.storage.session.set({ varysSites: { email, sites: list, fetchedAt: Date.now() - 2 * 86_400_000 } }),
  [EMAIL, sites] as const);

  test('an expired key on a site the last list does not track shows no panel, and asks nothing', async ({ page, context, settings }) => {
    // Ruling R11: the save notice says "not tracked" here, so the panel must not say "reconnect".
    await settings({ varysConnection: { ...connected, expired: true }, nodeEditor: false });
    const calls = await stubVarys(context, answering(ready()));
    await lastList(context, ['nursing.columbia.edu']);
    const seen = await listenInWorker(context);

    await page.goto(FORM);
    await expect.poll(async () => (await seen()).some(m => m.type === 'varysSuggestions')).toBe(true);
    await page.waitForTimeout(1000);

    await expect(panel(page)).toHaveCount(0);
    expect(calls).toEqual([]);
  });

  test('an expired key on a site the last list tracks shows the reconnect copy, and asks nothing', async ({ page, context, settings }) => {
    await settings({ varysConnection: { ...connected, expired: true }, nodeEditor: false });
    const calls = await stubVarys(context, answering(ready()));
    await lastList(context, ['cuimc.columbia.edu']);
    await open(page);

    await expect(panel(page).getByText(EXPIRED)).toBeVisible();
    expect(calls).toEqual([]);
  });

  for (const [label, answer] of [
    ['Varys cannot be reached', () => 'abort' as const],
    ['Varys answers with an error', (call: VarysCall): VarysAnswer => call.path === '/api/extension/connection'
      ? { status: 200, body: SITES }
      : { status: 404, body: { detail: 'Not Found' } }],
  ] as const) {
    test(`no panel when, on the first look, ${label}`, async ({ page, context, settings }) => {
      // Otherwise a Varys that is down would put a panel on every Drupal page this person opens.
      await settings({ varysConnection: connected, nodeEditor: false });
      await stubVarys(context, answer);
      const seen = await listenInWorker(context);

      await page.goto(FORM);
      await expect.poll(async () => (await seen()).some(m => m.type === 'varysSuggestions')).toBe(true);
      await page.waitForTimeout(1500);

      await expect(panel(page)).toHaveCount(0);
    });
  }

  test('an error once the panel is up is said plainly, and Varys\'s own words go to the console', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    await stubVarys(context, varys(call => call.method === 'POST'
      ? { status: 500, body: { detail: 'Not Found' } }
      : { status: 200, body: { status: 'none' } }));
    await open(page);

    await panel(page).getByRole('button', { name: 'Ask Varys' }).click();

    await expect(panel(page).getByText(ERROR)).toBeVisible();
    await expect(panel(page).getByText('Not Found')).toHaveCount(0);
  });

  test('Insert works from the first moment when the body\'s editor loads late', async ({ page, context, settings }) => {
    // The Specialty form whose CKEditor attaches after the page loads, here after 3 s: the panel
    // waits for it, so the first Insert finds the editor rather than reporting there is none.
    const LATE = `${HOST}/node/17177/edit`;
    await context.route(LATE, route => route.fulfill({
      status: 200, contentType: 'text/html',
      body: read('node-edit-specialty-async.html').replace(
        'setTimeout(function () { Drupal.attachBehaviors(document); }, 600);',
        'setTimeout(function () { Drupal.attachBehaviors(document); }, 3000);'),
    }));
    await settings({ varysConnection: connected, nodeEditor: false });
    await stubVarys(context, answering(ready()));
    await open(page, LATE);

    await suggestedHeading(page, HEADING).getByRole('button', { name: 'Insert at cursor' }).click();

    await expect(panel(page).getByText('Inserted into the body.')).toBeVisible();
    expect(await page.evaluate(() => (window as any).__inserted)).toEqual(['<h2>Fish &amp; chips &lt;b&gt;</h2>']);
  });

  test('a browser that is not connected shows no panel and asks nothing', async ({ page, context, settings }) => {
    await settings({ nodeEditor: false });
    const calls = await stubVarys(context, answering(ready()));
    const seen = await listenInWorker(context);

    await page.goto(FORM);
    await expect.poll(async () => (await seen()).some(m => m.type === 'varysStatus')).toBe(true);
    await page.waitForTimeout(1000);

    await expect(panel(page)).toHaveCount(0);
    expect((await seen()).filter(m => m.type === 'varysSuggestions')).toEqual([]);
    expect(calls).toEqual([]);
  });

  test('Insert at cursor puts the heading in the body, escaped, and the save says so', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    const calls = await stubVarys(context, answering(ready()));
    await saveLands(context, SPECIALTY);
    await open(page, SPECIALTY);
    await expect(page.locator('form[data-d7-varys-capture]')).toHaveCount(1);

    await expect(panel(page).getByRole('list', { name: 'On the page now' }).getByText('Overview')).toBeVisible();
    await suggestedHeading(page, HEADING).getByRole('button', { name: 'Insert at cursor' }).click();

    await expect.poll(() => page.evaluate(() => (window as any).__inserted))
      .toEqual(['<h2>Fish &amp; chips &lt;b&gt;</h2>']);
    // The insert is marked once the worker's answer is back, which is when the panel says so.
    await expect(panel(page).getByText('Inserted into the body.')).toBeVisible();

    await Promise.all([
      page.waitForEvent('load'),
      page.evaluate(() => (document.querySelector('#edit-submit') as HTMLElement).click()),
    ]);
    await expect.poll(() => savesIn(calls).length).toBe(1);
    expect(savesIn(calls)[0].body.varys_filled).toEqual(['headings']);
  });

  test('Insert with no cursor asks the person to click in the body, and marks nothing', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    const calls = await stubVarys(context, answering(ready()));
    await saveLands(context, SPECIALTY);
    await open(page, SPECIALTY);
    await expect(page.locator('form[data-d7-varys-capture]')).toHaveCount(1);
    // The editor as it is before anyone has clicked in the body.
    await page.evaluate(() => {
      (window as any).CKEDITOR.instances['edit-body-und-0-value'].getSelection = () => ({ getRanges: () => [] });
    });

    await suggestedHeading(page, HEADING).getByRole('button', { name: 'Insert at cursor' }).click();

    await expect(panel(page).getByText(NO_CURSOR)).toBeVisible();
    expect(await page.evaluate(() => (window as any).__inserted)).toEqual([]);

    await Promise.all([
      page.waitForEvent('load'),
      page.evaluate(() => (document.querySelector('#edit-submit') as HTMLElement).click()),
    ]);
    await expect.poll(() => savesIn(calls).length).toBe(1);
    expect(savesIn(calls)[0].body.varys_filled).toEqual([]);
  });

  test('Copy puts the suggested heading on the clipboard', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: HOST });
    await stubVarys(context, answering(ready()));
    await open(page, SPECIALTY);

    await suggestedHeading(page, HEADING).getByRole('button', { name: 'Copy' }).click();

    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(HEADING);
    expect(await page.evaluate(() => (window as any).__inserted)).toEqual([]);
  });

  test('a search description field with text of its own says it overrides Summary', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    await stubVarys(context, answering(ready()));
    await serveForm(context, {
      edit: html => html.replace('name="metatags[und][description][value]" cols="60" rows="2"><',
        'name="metatags[und][description][value]" cols="60" rows="2">Our own description.<'),
    });
    await open(page);

    await expect(row(page, 'Search result description').getByText(INTO_OVERRIDE)).toBeVisible();
  });

  test("a search title keeps the site's name token after the suggestion, shows it, and Undo puts the pattern back", async ({ page, context, settings }) => {
    // Drupal metatag's stock default (ruling R16): replacing it whole would drop the site's name.
    await settings({ varysConnection: connected, nodeEditor: false });
    await stubVarys(context, answering(ready()));
    await serveForm(context, {
      edit: html => html.replace('name="metatags[und][title][value]" value=""',
        'name="metatags[und][title][value]" value="[node:title] | [site:name]"'),
    });
    await open(page);

    // What Use will write is what the panel says Varys suggests.
    await expect(row(page, 'Search result title').getByText('New Search Title | [site:name]')).toBeVisible();
    await row(page, 'Search result title').getByRole('button', { name: 'Use' }).click();
    expect(await page.inputValue(META_TITLE)).toBe('New Search Title | [site:name]');

    await row(page, 'Search result title').getByRole('button', { name: 'Undo' }).click();
    expect(await page.inputValue(META_TITLE)).toBe('[node:title] | [site:name]');
  });

  /** The List page itself at /node/23110, stating its own address in its head. */
  const servePage = (context: BrowserContext, head: string) => context.route(`${HOST}/node/23110`, route =>
    route.request().method() === 'GET'
      ? route.fulfill({
        status: 200, contentType: 'text/html',
        body: `<!doctype html><html><head><title>Our list</title>${head}</head><body><h1>Our list</h1></body></html>`,
      })
      : route.fallback());

  test('a form with no View tab asks about the address its page states, and a title fill keeps it', async ({ page, context, settings }) => {
    // Ruling R17: the form names only /node/23110, which Varys never crawled; the page says where it lives.
    await settings({ varysConnection: connected, nodeEditor: false });
    const calls = await stubVarys(context, answering(ready()));
    await servePage(context, `<link rel="shortlink" href="/node/23110"><link rel="canonical" href="${HOST}${ALIAS}">`);
    await open(page);

    expect(suggestionsIn(calls)[0].search).toBe('?page_url=' + encodeURIComponent(`${HOST}${ALIAS}`));
    await row(page, 'Title').getByRole('button', { name: 'Use' }).click();
    expect(await page.inputValue(TITLE)).toBe('A Better Title');
    expect(await page.isChecked(PATHAUTO)).toBe(false);
    expect(await page.inputValue(ALIAS_BOX)).toBe('faculty/our-list');
  });

  test('when the page states no address of this site, the form asks about /node/N as before', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    const calls = await stubVarys(context, answering(ready()));
    // Another site's address, as syndicated content would state it: not this page's.
    await servePage(context, `<link rel="canonical" href="https://www.columbiadoctors.org${ALIAS}">`);
    await open(page);

    expect(suggestionsIn(calls)[0].search).toBe('?page_url=' + encodeURIComponent(`${HOST}/node/23110`));
    await expect(row(page, 'Title').getByRole('button', { name: 'Use' })).toBeDisabled();
  });

  /** Records every request for `url` and answers it with a page stating the List page's alias. */
  const recordReads = async (context: BrowserContext, url: string, host = HOST) => {
    const reads: string[] = [];
    await context.route(url, route => {
      reads.push(route.request().url());
      return route.fulfill({
        status: 200, contentType: 'text/html',
        body: `<!doctype html><html><head><link rel="canonical" href="${host}${ALIAS}"></head><body></body></html>`,
      });
    });
    return reads;
  };

  test('on a site Varys does not track, the page behind /node/N is never read, and nothing is asked', async ({ page, context, settings }) => {
    // Ruling R19: whether the site is tracked is settled before any read of the page.
    const OTHER = 'https://vagelos.columbia.edu';
    await settings({ varysConnection: connected, nodeEditor: false });
    const calls = await stubVarys(context, answering(ready()));
    const reads = await recordReads(context, `${OTHER}/node/23110`, OTHER);
    const seen = await listenInWorker(context);

    await page.goto(`${OTHER}/node/23110/edit`);
    await expect.poll(async () => (await seen()).some(m => m.type === 'varysSuggestions')).toBe(true);
    await page.waitForTimeout(1000);

    expect(reads).toEqual([]);
    expect(suggestionsIn(calls)).toEqual([]);
    await expect(panel(page)).toHaveCount(0);
    // It asked first, and then went on as before: asking about /node/N, which the worker refused.
    expect((await seen()).filter(m => m.type === 'varysSiteTracked').map(m => m.pageUrl)).toEqual([`${OTHER}/node/23110`]);
    expect((await seen()).filter(m => m.type === 'varysSuggestions').map(m => m.pageUrl)).toEqual([`${OTHER}/node/23110`]);
  });

  test('when the list of tracked sites cannot be had, the page behind /node/N is not read', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    await stubVarys(context, () => 'abort');
    const reads = await recordReads(context, `${HOST}/node/23110`);
    const seen = await listenInWorker(context);

    await page.goto(FORM);
    await expect.poll(async () => (await seen()).some(m => m.type === 'varysSuggestions')).toBe(true);
    await page.waitForTimeout(1000);

    expect(reads).toEqual([]);
    expect((await seen()).filter(m => m.type === 'varysSuggestions').map(m => m.pageUrl)).toEqual([`${HOST}/node/23110`]);
  });

  test('a /node/N that redirects to another site is not followed there, and /node/N stands', async ({ page, context, settings }) => {
    /**
     * Playwright neither routes nor reliably reports the hop after a fulfilled redirect, so this
     * pins what the panel does with such a page (falls back to /node/N); that the hop is never
     * SENT is shown against real servers in varys-public-address.spec.ts ("fetchSitePage"). The
     * target never resolves, so nothing here can leave the machine whichever way it goes.
     */
    await settings({ varysConnection: connected, nodeEditor: false });
    const calls = await stubVarys(context, answering(ready()));
    const asked: string[] = [];
    await context.route(`${HOST}/node/23110`, route => {
      asked.push(route.request().url());
      return route.fulfill({ status: 302, headers: { location: `https://elsewhere.invalid${ALIAS}` } });
    });
    await open(page);

    expect(asked).toEqual([`${HOST}/node/23110`]);
    expect(suggestionsIn(calls)[0].search).toBe('?page_url=' + encodeURIComponent(`${HOST}/node/23110`));
    await expect(row(page, 'Title').getByRole('button', { name: 'Use' })).toBeDisabled();
  });

  /** The List form as Drupal re-renders it after `button`: with the title and search title filled, pathauto off, the address kept. */
  const rerendered = (html: string) => html
    .replace(/(<body[^>]*>)/, `$1<ul class="tabs primary"><li><a href="${ALIAS}">View</a></li>`
      + '<li><a href="/node/23110/edit">Edit</a></li></ul>')
    .replace('name="metatags[und][title][value]" value=""', 'name="metatags[und][title][value]" value="New Search Title"')
    .replace('name="title_field[und][0][value]" value=""', 'name="title_field[und][0][value]" value="A Better Title"')
    .replace('name="path[pathauto]" value="1" checked="checked"', 'name="path[pathauto]" value="1"')
    .replace('name="path[alias]" value="" size="60" maxlength="255" class="form-text" disabled="disabled"',
      'name="path[alias]" value="faculty/our-list" size="60" maxlength="255" class="form-text"');

  for (const [label, button, rerenderOn] of [
    ['a Preview (View changes)', '#edit-preview-changes', 'View changes'],
    ['a save Drupal rejects', '#edit-submit', 'Save as draft'],
  ] as const) {
    test(`after ${label}, the re-rendered form keeps Undo, the keep-address note and what the next save reports`, async ({ page, context, settings }) => {
      // Ruling R18: the fills are still in the re-rendered form, so the panel must still own them.
      await settings({ varysConnection: connected, nodeEditor: false });
      const calls = await stubVarys(context, answering(ready()));
      await serveForm(context, { viewTab: ALIAS });
      // Drupal re-renders the form for `rerenderOn`; any other submit is a save that goes through.
      await context.route(FORM, route => {
        const request = route.request();
        if (request.method() !== 'POST') return route.fallback();
        if ((request.postData() ?? '').includes(rerenderOn)) {
          return route.fulfill({ status: 200, contentType: 'text/html', body: rerendered(read('captured/list-populated.html')) });
        }
        return route.fulfill({
          status: 200, contentType: 'text/html',
          body: `<!doctype html><html><head><script>history.replaceState(null, '', '/news/foo');</script></head>`
            + '<body><h1>Foo</h1></body></html>',
        });
      });
      await open(page);
      await expect(page.locator('form.node-form[data-d7-varys-capture]')).toHaveCount(1);

      await row(page, 'Search result title').getByRole('button', { name: 'Use' }).click();
      await row(page, 'Title').getByRole('button', { name: 'Use' }).click();
      await expect(panel(page).getByText(KEEPS_ADDRESS)).toBeVisible();

      await Promise.all([
        page.waitForEvent('load'),
        page.evaluate(b => (document.querySelector(b) as HTMLElement).click(), button),
      ]);
      await expect(panel(page)).toHaveCount(1, { timeout: OVERLAY_MOUNT_TIMEOUT });
      expect(await page.inputValue(META_TITLE)).toBe('New Search Title');

      await expect(row(page, 'Search result title').getByRole('button', { name: 'Undo' })).toBeVisible();
      await expect(row(page, 'Title').getByRole('button', { name: 'Undo' })).toBeVisible();
      await expect(panel(page).getByText(KEEPS_ADDRESS)).toBeVisible();

      // Undo still works across the re-render...
      await row(page, 'Search result title').getByRole('button', { name: 'Undo' }).click();
      expect(await page.inputValue(META_TITLE)).toBe('');
      await expect(row(page, 'Search result title').getByRole('button', { name: 'Use' })).toBeVisible();

      // ...and the save that follows still reports the title Varys filled.
      await expect(page.locator('form.node-form[data-d7-varys-capture]')).toHaveCount(1);
      await Promise.all([
        page.waitForEvent('load'),
        page.evaluate(() => (document.querySelector('#edit-submit-publish') as HTMLElement).click()),
      ]);
      await expect.poll(() => savesIn(calls).length).toBe(1);
      expect(savesIn(calls)[0].body.varys_filled).toEqual(['title']);
    });
  }

  test('after a save goes through, the reopened form takes nothing up', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    const calls = await stubVarys(context, answering(ready()));
    await saveLands(context, FORM);
    // Once saved, Drupal holds the filled text, and the reopened form shows it: exactly what a
    // carried record would match, so only dropping it at the save keeps it from coming back.
    let saved = false;
    await serveForm(context, {
      edit: html => (saved
        ? html.replace('name="metatags[und][title][value]" value=""', 'name="metatags[und][title][value]" value="New Search Title"')
        : html),
    });
    await open(page);
    await expect(page.locator('form.node-form[data-d7-varys-capture]')).toHaveCount(1);

    await row(page, 'Search result title').getByRole('button', { name: 'Use' }).click();
    await Promise.all([
      page.waitForEvent('load'),
      page.evaluate(() => (document.querySelector('#edit-submit-publish') as HTMLElement).click()),
    ]);
    await expect.poll(() => savesIn(calls).length).toBe(1);
    expect(savesIn(calls)[0].body.varys_filled).toEqual(['meta_title']);

    saved = true;
    await open(page);
    expect(await page.inputValue(META_TITLE)).toBe('New Search Title');
    await expect(row(page, 'Search result title')).toBeVisible();
    // Neither Undo (nothing was taken up) nor Use (the field already holds the suggestion).
    await expect(row(page, 'Search result title').getByRole('button')).toHaveCount(0);

    await expect(page.locator('form.node-form[data-d7-varys-capture]')).toHaveCount(1);
    await Promise.all([
      page.waitForEvent('load'),
      page.evaluate(() => (document.querySelector('#edit-submit-publish') as HTMLElement).click()),
    ]);
    await expect.poll(() => savesIn(calls).length).toBe(2);
    expect(savesIn(calls)[1].body.varys_filled).toEqual([]);
  });

  test('the panel works with the Two-Pane Editor on, clear of its Save buttons', async ({ page, context, settings }) => {
    /**
     * The Specialty form whose CKEditor attaches late, made later still. The panel and the
     * Two-Pane Editor both wait for it, and the editor then still detaches and re-attaches
     * CKEditor before its bar of Save buttons appears, so the bar arrives after the panel: the
     * panel must move clear of it with nothing scrolled or resized.
     */
    const LATE = `${HOST}/node/17177/edit`;
    await context.route(LATE, route => route.fulfill({
      status: 200, contentType: 'text/html',
      body: read('node-edit-specialty-async.html').replace(
        'setTimeout(function () { Drupal.attachBehaviors(document); }, 600);',
        'setTimeout(function () { Drupal.attachBehaviors(document); }, 3000);'),
    }));
    await settings({ varysConnection: connected, nodeEditor: true });
    // Long enough that, left alone, the panel would reach the top of the window and the editor's bar.
    await stubVarys(context, answering(ready({ clinical_review_note: 'A long note. '.repeat(60) })));
    await open(page, LATE);
    await expect(page.getByRole('button', { name: 'Publish', exact: true })).toBeVisible({ timeout: OVERLAY_MOUNT_TIMEOUT });

    const overlaps = async () => {
      const box = await panel(page).boundingBox();
      const buttons = await Promise.all([
        page.getByRole('button', { name: 'Publish', exact: true }).boundingBox(),
        page.getByRole('button', { name: 'Save draft to Drupal' }).boundingBox(),
      ]);
      return buttons.some(b => box && b && b.x < box.x + box.width && box.x < b.x + b.width
        && b.y < box.y + box.height && box.y < b.y + b.height);
    };
    // Before anything is touched: the bar arrived after the panel, which has moved clear of it.
    await expect.poll(overlaps).toBe(false);

    await row(page, 'Search result title').getByRole('button', { name: 'Use' }).click();
    expect(await page.inputValue(META_TITLE)).toBe('New Search Title');

    await page.setViewportSize({ width: 760, height: 700 });
    await expect.poll(overlaps).toBe(false);
  });

  test("the panel never covers Drupal's Save or Preview buttons, and one click folds it to a line", async ({ page, context, settings }) => {
    /**
     * A form whose own buttons are on screen (the captured List form was taken with the
     * Two-Pane Editor on, so its native form is hidden), with room above and below to scroll
     * them anywhere in the window.
     */
    const FORM_WITH_BUTTONS = `${HOST}/node/26981/edit`;
    await context.route(FORM_WITH_BUTTONS, route => route.fulfill({
      status: 200, contentType: 'text/html',
      body: read('node-edit-two-save-buttons.html')
        .replace('<body class="node-type-page">', '<body class="node-type-page"><div style="height:1200px"></div>')
        .replace('</body>', '<div style="height:1200px"></div></body>'),
    }));
    await settings({ varysConnection: connected, nodeEditor: false });
    await stubVarys(context, answering(ready({ clinical_review_note: 'A long note. '.repeat(20) })));
    // Narrow enough that the panel and Drupal's row of buttons share the same columns.
    await page.setViewportSize({ width: 760, height: 640 });
    await open(page, FORM_WITH_BUTTONS);

    const BUTTONS = ['#edit-submit', '#edit-submit-publish', '#edit-preview-changes'];
    const overlaps = async () => {
      const box = await panel(page).boundingBox();
      if (!box) return 'no panel';
      for (const selector of BUTTONS) {
        const b = await page.locator(selector).boundingBox();
        if (!b) return `${selector} has no box`;
        if (b.x < box.x + box.width && box.x < b.x + b.width && b.y < box.y + box.height && box.y < b.y + b.height) {
          return selector;
        }
      }
      return 'clear';
    };
    const top = await page.evaluate(() =>
      (document.querySelector('#edit-submit-publish') as HTMLElement).getBoundingClientRect().top + window.scrollY);
    // The buttons near the bottom of the window, in its middle, and near its top.
    for (const at of [600, 400, 300, 120]) {
      await page.evaluate(y => window.scrollTo(0, y), top - at);
      await expect.poll(overlaps).toBe('clear');
    }

    await panel(page).getByRole('button', { name: new RegExp(HEADER) }).click();
    await expect(row(page, 'Search result title')).toHaveCount(0);
    expect((await panel(page).boundingBox())!.height).toBeLessThan(60);
    await panel(page).getByRole('button', { name: new RegExp(HEADER) }).click();
    await expect(row(page, 'Search result title')).toBeVisible();
  });

  // ---------------------------------------------------- doctors named but not in Related Profiles

  /** A published News page: Jane Q. Roe, MD is in Related Profiles, with one empty row after her. */
  const NEWS = `${HOST}/node/9001/edit`;
  const PROFILE_ROWS = '[name^="field_cola_cups_profiles[und]"][name$="[target_id]"]';
  const profileRow = (delta: number) => `[name="field_cola_cups_profiles[und][${delta}][target_id]"]`;
  const ROE = 'Jane Q. Roe, MD';
  const ROE_IN_FORM = 'Jane Q. Roe, MD (9001)';
  const STEELE = 'Jacqueline L Steele, MD';
  const STEELE_KEY = 'Jacqueline L Steele, MD (9002)';
  const LEE = 'Ana Lee, MD';
  const LEE_KEY = 'Ana Lee, MD (9003)';
  const NAMED = /^Named in this article but not in Related Profiles: /;
  const doctor = (page: Page, name: string) =>
    row(page, `Named in this article but not in Related Profiles: ${name}`);
  const addButton = (page: Page, name: string) => doctor(page, name).getByRole('button', { name: 'Add', exact: true });
  const undoButton = (page: Page, name: string) => doctor(page, name).getByRole('button', { name: 'Undo', exact: true });

  /**
   * The site's own Related Profiles lookup, answering from `people` (name → the keys Drupal
   * would offer) and recording every name it was asked about. `hold` keeps one name's answer
   * back until its promise settles. Anything not listed is answered empty.
   */
  const directory = async (
    context: BrowserContext,
    people: Record<string, Record<string, string> | 'fail'>,
    hold: Record<string, Promise<void>> = {},
  ) => {
    const asked: string[] = [];
    await context.route('**cuimc.columbia.edu/index.php**cola_cups_profiles**', async route => {
      const url = decodeURIComponent(route.request().url());
      const name = url.slice(url.lastIndexOf('/') + 1);
      asked.push(name);
      await hold[name];
      const answer = people[name] ?? {};
      if (answer === 'fail') return route.fulfill({ status: 500, contentType: 'text/html', body: 'Error' });
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(answer) });
    });
    return asked;
  };
  const everyone = { [STEELE]: { [STEELE_KEY]: STEELE }, [LEE]: { [LEE_KEY]: LEE } };

  /** The News form, changed when a test asks. */
  const serveNews = (context: BrowserContext, edit: (html: string) => string) =>
    context.route(NEWS, route => route.request().method() !== 'GET'
      ? route.fallback()
      : route.fulfill({ status: 200, contentType: 'text/html', body: edit(read('node-edit-news-varys.html')) }));

  test('a doctor named in the article but not in Related Profiles gets a row, and one already there does not', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    // Jane is in the form as "Jane Q. Roe, MD (9001)"; Varys names her by the directory's name, in any case.
    const calls = await stubVarys(context, answering(ready({ named_doctors: ['jane q.  roe, md', STEELE] })));
    const asked = await directory(context, everyone);
    await open(page, NEWS);

    await expect(doctor(page, STEELE)).toBeVisible();
    await expect(doctor(page, STEELE)).toContainText(`Named in this article but not in Related Profiles: ${STEELE}`);
    await expect(addButton(page, STEELE)).toBeVisible();
    await expect(undoButton(page, STEELE)).toHaveCount(0);
    await expect(panel(page).getByRole('group', { name: NAMED })).toHaveCount(1);

    // Offering is not doing: nothing written, nothing asked of the site, and nothing sent to
    // Varys beyond what opening the panel asks (the sites list, suggestions, broken links).
    expect(await page.inputValue(profileRow(0))).toBe(ROE_IN_FORM);
    expect(await page.inputValue(profileRow(1))).toBe('');
    expect(asked).toEqual([]);
    expect(calls.filter(c => c.path !== '/api/extension/connection' && !c.path.startsWith('/api/extension/suggestions')
      && c.path !== '/api/extension/broken-links')).toEqual([]);
  });

  test('no row when every doctor the article names is already in Related Profiles, or it names none', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    await stubVarys(context, answering(ready({ named_doctors: [ROE] })));
    await open(page, NEWS);
    await expect(row(page, 'Search result title')).toBeVisible();
    await expect(panel(page).getByRole('group', { name: NAMED })).toHaveCount(0);
  });

  test('a page Varys has not written suggestions for still offers a doctor the article names', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    // Jane is already in Related Profiles, so only Steele is offered.
    await stubVarys(context, answering({ status: 'none', named_doctors: [ROE, STEELE] }));
    const asked = await directory(context, everyone);
    await open(page, NEWS);

    await expect(panel(page).getByText(NONE)).toBeVisible();
    await expect(panel(page).getByRole('button', { name: 'Ask Varys' })).toBeEnabled();
    await expect(panel(page).getByRole('group', { name: NAMED })).toHaveCount(1);

    await addButton(page, STEELE).click();

    await expect(doctor(page, STEELE)).toContainText('Added.');
    expect(await page.inputValue(profileRow(1))).toBe(STEELE_KEY);
    expect(await page.inputValue(profileRow(0))).toBe(ROE_IN_FORM);
    expect(asked).toEqual([STEELE]);

    await undoButton(page, STEELE).click();

    expect(await page.inputValue(profileRow(1))).toBe('');
    await expect(addButton(page, STEELE)).toBeVisible();
  });

  test('a page with no suggestions from an older Varys, with no named_doctors, offers no doctor', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    await stubVarys(context, answering({ status: 'none' }));
    await open(page, NEWS);

    await expect(panel(page).getByText(NONE)).toBeVisible();
    await expect(panel(page).getByRole('group', { name: NAMED })).toHaveCount(0);
  });

  test('an older Varys answer without named_doctors shows the suggestions and no doctor rows', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    // ready() is the older shape: no named_doctors key at all.
    expect('named_doctors' in ready()).toBe(false);
    await stubVarys(context, answering(ready()));
    await open(page, NEWS);

    await expect(row(page, 'Search result title').getByRole('button', { name: 'Use' })).toBeVisible();
    await expect(panel(page).getByRole('group', { name: NAMED })).toHaveCount(0);
  });

  test('rows are hidden on a form without Related Profiles', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    await stubVarys(context, answering(ready({ named_doctors: [STEELE] })));
    await serveNews(context, html => {
      const cut = html.replace(/<div class="field-type-entityreference[\s\S]*?(?=\s*<fieldset class="form-wrapper" id="edit-metatags)/, '');
      expect(cut).not.toContain('field_cola_cups_profiles');
      return cut;
    });
    await open(page, NEWS);

    await expect(row(page, 'Search result title').getByRole('button', { name: 'Use' })).toBeVisible();
    await expect(panel(page).getByRole('group', { name: NAMED })).toHaveCount(0);
    await expect(panel(page).getByText(STEELE)).toHaveCount(0);
  });

  test('Add fills one Related Profiles row, and Undo clears it', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    await stubVarys(context, answering(ready({ named_doctors: [STEELE] })));
    const asked = await directory(context, everyone);
    await open(page, NEWS);

    await addButton(page, STEELE).click();

    await expect(doctor(page, STEELE)).toContainText('Added.');
    // The site's own key, in the empty row after Jane, who is left as she was.
    expect(await page.inputValue(profileRow(1))).toBe(STEELE_KEY);
    expect(await page.inputValue(profileRow(0))).toBe(ROE_IN_FORM);
    expect(await page.locator(PROFILE_ROWS).count()).toBe(2);
    expect(asked).toEqual([STEELE]);
    await expect(addButton(page, STEELE)).toHaveCount(0);
    await expect(undoButton(page, STEELE)).toBeVisible();

    await undoButton(page, STEELE).click();

    expect(await page.inputValue(profileRow(1))).toBe('');
    expect(await page.inputValue(profileRow(0))).toBe(ROE_IN_FORM);
    expect(await page.locator(PROFILE_ROWS).count()).toBe(2);
    await expect(doctor(page, STEELE)).not.toContainText('Added.');
    await expect(addButton(page, STEELE)).toBeVisible();
    await expect(undoButton(page, STEELE)).toHaveCount(0);
  });

  test('a second doctor goes in a new row, and each Undo clears only its own', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    await stubVarys(context, answering(ready({ named_doctors: [STEELE, LEE] })));
    await directory(context, everyone);
    await open(page, NEWS);

    await addButton(page, STEELE).click();
    await expect(doctor(page, STEELE)).toContainText('Added.');
    await addButton(page, LEE).click();
    await expect(doctor(page, LEE)).toContainText('Added.');

    // Steele took the empty row; Lee needed "Add another item".
    expect(await page.locator(PROFILE_ROWS).count()).toBe(3);
    expect(await page.inputValue(profileRow(1))).toBe(STEELE_KEY);
    expect(await page.inputValue(profileRow(2))).toBe(LEE_KEY);

    await undoButton(page, STEELE).click();
    expect(await page.inputValue(profileRow(1))).toBe('');
    expect(await page.inputValue(profileRow(2))).toBe(LEE_KEY);
    await expect(undoButton(page, LEE)).toBeVisible();

    await undoButton(page, LEE).click();
    expect(await page.inputValue(profileRow(2))).toBe('');
    expect(await page.inputValue(profileRow(0))).toBe(ROE_IN_FORM);
  });

  test('one Add at a time: the rest wait for the lookup in flight', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    await stubVarys(context, answering(ready({ named_doctors: [STEELE, LEE] })));
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const asked = await directory(context, everyone, { [STEELE]: held });
    await open(page, NEWS);

    await addButton(page, STEELE).click();
    await expect.poll(() => asked).toEqual([STEELE]);
    // Two adds at once would both choose the same empty row.
    await expect(addButton(page, STEELE)).toBeDisabled();
    await expect(addButton(page, LEE)).toBeDisabled();

    release();
    await expect(doctor(page, STEELE)).toContainText('Added.');
    await expect(addButton(page, LEE)).toBeEnabled();
    await addButton(page, LEE).click();
    await expect(doctor(page, LEE)).toContainText('Added.');
    expect(await page.inputValue(profileRow(1))).toBe(STEELE_KEY);
    expect(await page.inputValue(profileRow(2))).toBe(LEE_KEY);
  });

  for (const [label, answer, copy, retry] of [
    ['the site has no such profile', {}, 'Not found in Related Profiles — add by hand.', false],
    ['two profiles have that name', { [STEELE_KEY]: STEELE, 'Jacqueline L Steele, MD (9099)': STEELE },
      'More than one match — add by hand.', false],
    ['the site cannot be asked', 'fail', "Couldn't check — add by hand.", true],
  ] as [string, Record<string, string> | 'fail', string, boolean][]) {
    test(`when ${label}, nobody is added, the row says so, and the save does not claim it`, async ({ page, context, settings }) => {
      await settings({ varysConnection: connected, nodeEditor: false });
      const calls = await stubVarys(context, answering(ready({ named_doctors: [STEELE] })));
      await directory(context, { [STEELE]: answer });
      await saveLands(context, NEWS);
      await open(page, NEWS);
      await expect(page.locator('form.node-form[data-d7-varys-capture]')).toHaveCount(1);

      await addButton(page, STEELE).click();

      await expect(doctor(page, STEELE)).toContainText(copy);
      await expect(undoButton(page, STEELE)).toHaveCount(0);
      // Only a lookup that could not be made is worth pressing again.
      await expect(addButton(page, STEELE)).toHaveCount(retry ? 1 : 0);
      expect(await page.inputValue(profileRow(1))).toBe('');
      expect(await page.locator(PROFILE_ROWS).count()).toBe(2);

      await Promise.all([
        page.waitForEvent('load'),
        page.evaluate(() => (document.querySelector('#edit-submit-publish') as HTMLElement).click()),
      ]);
      await expect.poll(() => savesIn(calls).length).toBe(1);
      expect(savesIn(calls)[0].body.varys_filled).toEqual([]);
    });
  }

  test('a doctor who turns out to be in the form already is said to be, and is not added twice', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    await stubVarys(context, answering(ready({ named_doctors: [STEELE] })));
    const asked = await directory(context, everyone);
    await open(page, NEWS);
    await expect(addButton(page, STEELE)).toBeVisible();
    // Put there without an input event, as Drupal's own script might: the panel has not noticed.
    await page.evaluate(([selector, value]) => {
      (document.querySelector(selector) as HTMLInputElement).value = value;
    }, [profileRow(1), STEELE_KEY] as const);

    await addButton(page, STEELE).click();

    await expect(doctor(page, STEELE)).toContainText('Already in Related Profiles.');
    await expect(doctor(page, STEELE).getByRole('button')).toHaveCount(0);
    expect(asked).toEqual([]);
    expect(await page.locator(PROFILE_ROWS).count()).toBe(2);
    expect(await page.inputValue(profileRow(1))).toBe(STEELE_KEY);
  });

  test('a row the person has changed since the Add is theirs: Undo goes and Add comes back', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    await stubVarys(context, answering(ready({ named_doctors: [STEELE] })));
    await directory(context, everyone);
    await open(page, NEWS);
    await addButton(page, STEELE).click();
    await expect(undoButton(page, STEELE)).toBeVisible();

    await typeInto(page, profileRow(1), 'Someone Else, MD (9100)');

    await expect(undoButton(page, STEELE)).toHaveCount(0);
    await expect(addButton(page, STEELE)).toBeVisible();
    await expect(doctor(page, STEELE)).not.toContainText('Added.');
    expect(await page.inputValue(profileRow(1))).toBe('Someone Else, MD (9100)');
  });

  test('a doctor the person puts in by hand needs no row', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    await stubVarys(context, answering(ready({ named_doctors: [STEELE, LEE] })));
    await open(page, NEWS);
    await expect(doctor(page, STEELE)).toBeVisible();

    await typeInto(page, profileRow(1), STEELE_KEY);

    await expect(doctor(page, STEELE)).toHaveCount(0);
    await expect(doctor(page, LEE)).toBeVisible();
  });

  // Drupal 7's entityreference quotes a whole label holding a comma, id and all — every doctor's
  // directory name holds one — both in what its autocomplete answers and in a value it renders.
  const QUOTED_ROE = `"${ROE_IN_FORM}"`;
  const QUOTED_STEELE_KEY = `"${STEELE_KEY}"`;

  test('a doctor already in Related Profiles as Drupal quotes the value gets no row', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    await stubVarys(context, answering(ready({ named_doctors: [ROE, STEELE] })));
    await serveNews(context, html => {
      const quoted = html.replace(`value="${ROE_IN_FORM}"`, `value="&quot;${ROE_IN_FORM}&quot;"`);
      expect(quoted).not.toBe(html);
      return quoted;
    });
    await open(page, NEWS);

    expect(await page.inputValue(profileRow(0))).toBe(QUOTED_ROE);
    await expect(doctor(page, STEELE)).toBeVisible();
    await expect(doctor(page, ROE)).toHaveCount(0);
    await expect(panel(page).getByRole('group', { name: NAMED })).toHaveCount(1);
  });

  test('Add finds the site\'s quoted key, writes it exactly, and Undo clears it', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    await stubVarys(context, answering(ready({ named_doctors: [STEELE] })));
    const asked = await directory(context, { [STEELE]: { [QUOTED_STEELE_KEY]: STEELE } });
    await open(page, NEWS);

    await addButton(page, STEELE).click();

    await expect(doctor(page, STEELE)).toContainText('Added.');
    expect(await page.inputValue(profileRow(1))).toBe(QUOTED_STEELE_KEY);
    expect(asked).toEqual([STEELE]);
    await undoButton(page, STEELE).click();
    expect(await page.inputValue(profileRow(1))).toBe('');
    await expect(addButton(page, STEELE)).toBeVisible();
  });

  test('a doctor the person puts in by hand, as Drupal quotes it, needs no row', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    await stubVarys(context, answering(ready({ named_doctors: [STEELE, LEE] })));
    await open(page, NEWS);
    await expect(doctor(page, STEELE)).toBeVisible();

    await typeInto(page, profileRow(1), QUOTED_STEELE_KEY);

    await expect(doctor(page, STEELE)).toHaveCount(0);
    await expect(doctor(page, LEE)).toBeVisible();
  });

  test('a save after Add sends related_profiles as filled, and after Undo it does not', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    const calls = await stubVarys(context, answering(ready({ named_doctors: [STEELE] })));
    await directory(context, everyone);
    await saveLands(context, NEWS);
    await open(page, NEWS);
    await expect(page.locator('form.node-form[data-d7-varys-capture]')).toHaveCount(1);

    await addButton(page, STEELE).click();
    await expect(undoButton(page, STEELE)).toBeVisible();
    await Promise.all([
      page.waitForEvent('load'),
      page.evaluate(() => (document.querySelector('#edit-submit-publish') as HTMLElement).click()),
    ]);
    await expect.poll(() => savesIn(calls).length).toBe(1);
    expect(savesIn(calls)[0].body.varys_filled).toEqual(['related_profiles']);

    // The same page again, put back before saving: nothing is claimed.
    await open(page, NEWS);
    await expect(page.locator('form.node-form[data-d7-varys-capture]')).toHaveCount(1);
    await addButton(page, STEELE).click();
    await undoButton(page, STEELE).click();
    await expect(addButton(page, STEELE)).toBeVisible();
    await Promise.all([
      page.waitForEvent('load'),
      page.evaluate(() => (document.querySelector('#edit-submit-publish') as HTMLElement).click()),
    ]);
    await expect.poll(() => savesIn(calls).length).toBe(2);
    expect(savesIn(calls)[1].body.varys_filled).toEqual([]);
  });

  test('Undo of one doctor keeps related_profiles marked while another stays added', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    const calls = await stubVarys(context, answering(ready({ named_doctors: [STEELE, LEE] })));
    await directory(context, everyone);
    await saveLands(context, NEWS);
    await open(page, NEWS);
    await expect(page.locator('form.node-form[data-d7-varys-capture]')).toHaveCount(1);

    await addButton(page, STEELE).click();
    await expect(undoButton(page, STEELE)).toBeVisible();
    await addButton(page, LEE).click();
    await expect(undoButton(page, LEE)).toBeVisible();
    await undoButton(page, STEELE).click();
    await expect(addButton(page, STEELE)).toBeVisible();
    await Promise.all([
      page.waitForEvent('load'),
      page.evaluate(() => (document.querySelector('#edit-submit-publish') as HTMLElement).click()),
    ]);

    await expect.poll(() => savesIn(calls).length).toBe(1);
    expect(savesIn(calls)[0].body.varys_filled).toEqual(['related_profiles']);
  });

  /**
   * The worker's CKEditor 4 helpers behind Show me and Remove link: they find a dead address's
   * links in the body by what each href resolves to on the public page, which is how Varys
   * found them, and never save. The Specialty form's stub records what was selected,
   * scrolled to, marked and unwrapped.
   */
  test.describe('broken links: finding and unlinking in the body', () => {
    const BODY_ID = 'edit-body-und-0-value';
    /** The Specialty page's public address, which relative hrefs in its body resolve against. */
    const PAGE_URL = `${HOST}/specialties/substance-use-disorders`;
    const DEAD = 'https://www.cuimc.columbia.edu/our-faculty';
    /** One dead address linked twice (relative, and absolute with a fragment, a trailing slash and
     *  an upper-case host), and a live link that must be left alone. */
    const LINKED = '<p>See <a href="/our-faculty"><strong>our</strong> faculty</a> and the '
      + '<a href="https://WWW.cuimc.columbia.edu/our-faculty/#list">full list</a>.</p>'
      + '<p>Also <a href="/about">about us</a>.</p>';
    const UNLINKED = '<p>See <strong>our</strong> faculty and the full list.</p>'
      + '<p>Also <a href="/about">about us</a>.</p>';

    const openSpecialty = async (page: Page, body: string) => {
      await page.goto(SPECIALTY);
      await expect(page.locator(`#${BODY_ID}`)).toHaveCount(1);
      await page.evaluate(([id, html]) => {
        const w = window as any;
        w.CKEDITOR.instances[id]._data = html;
        w.__shown = []; w.__scrolled = []; w.__marked = []; w.__unlinked = [];
      }, [BODY_ID, body] as const);
    };
    const editorData = (page: Page) => page.evaluate(id => (window as any).CKEDITOR.instances[id].getData(), BODY_ID);
    const recorded = (page: Page, name: '__shown' | '__scrolled' | '__marked' | '__unlinked') =>
      page.evaluate(n => (window as any)[n], name);

    test('show me highlights the matching link', async ({ page, context, extensionId, settings }) => {
      await settings({ nodeEditor: false });
      const body = '<p>Read <a href="https://www.example.org/gone">the report</a> and '
        + '<a href="https://www.example.org/kept">this one</a>.</p>';
      await openSpecialty(page, body);

      const reply = await asContentScript(page, context, extensionId,
        { type: 'showRichEditorLink', elementId: BODY_ID, url: 'https://www.example.org/gone', pageUrl: PAGE_URL });

      expect(reply).toEqual({ result: 'shown' });
      expect(await recorded(page, '__shown')).toEqual(['https://www.example.org/gone']);
      expect(await recorded(page, '__scrolled')).toEqual(['https://www.example.org/gone']);
      // Marked with an attribute CKEditor drops from what it saves, so the highlight can never be saved.
      const marked: [string, string][] = await recorded(page, '__marked');
      expect(marked.map(([href]) => href)).toEqual(['https://www.example.org/gone']);
      expect(marked.every(([, attr]) => attr.startsWith('data-cke-'))).toBe(true);
      expect(await editorData(page)).toBe(body);
    });

    test('matches a relative href against the absolute address', async ({ page, context, extensionId, settings }) => {
      await settings({ nodeEditor: false });
      await openSpecialty(page, LINKED);

      const reply = await asContentScript(page, context, extensionId,
        { type: 'showRichEditorLink', elementId: BODY_ID, url: DEAD, pageUrl: PAGE_URL });

      expect(reply).toEqual({ result: 'shown' });
      // The first is selected and scrolled to; both are marked; /about is not.
      expect(await recorded(page, '__shown')).toEqual(['/our-faculty']);
      expect(await recorded(page, '__scrolled')).toEqual(['/our-faculty']);
      expect((await recorded(page, '__marked') as [string, string][]).map(([href]) => href))
        .toEqual(['/our-faculty', 'https://WWW.cuimc.columbia.edu/our-faculty/#list']);
    });

    test('unlinks every matching link and keeps the words', async ({ page, context, extensionId, settings }) => {
      await settings({ nodeEditor: false });
      await openSpecialty(page, LINKED);

      const reply = await asContentScript(page, context, extensionId,
        { type: 'unlinkRichEditorLink', elementId: BODY_ID, url: DEAD, pageUrl: PAGE_URL });

      expect(reply).toEqual({ result: 'removed', count: 2, before: LINKED, after: UNLINKED });
      expect(await recorded(page, '__unlinked')).toEqual(['/our-faculty', 'https://WWW.cuimc.columbia.edu/our-faculty/#list']);
      expect(await editorData(page)).toBe(UNLINKED);
      // updateElement() ran, so the textarea the form submits has it too; nothing was submitted.
      expect(await page.locator(`#${BODY_ID}`).inputValue()).toBe(UNLINKED);
      expect(page.url()).toBe(SPECIALTY);
    });

    test('link not in the body is not-found', async ({ page, context, extensionId, settings }) => {
      await settings({ nodeEditor: false });
      await openSpecialty(page, LINKED);
      const elsewhere = { url: 'https://www.cuimc.columbia.edu/somewhere-else', pageUrl: PAGE_URL };

      expect(await asContentScript(page, context, extensionId, { type: 'showRichEditorLink', elementId: BODY_ID, ...elsewhere }))
        .toEqual({ result: 'not-found' });
      expect(await asContentScript(page, context, extensionId, { type: 'unlinkRichEditorLink', elementId: BODY_ID, ...elsewhere }))
        .toEqual({ result: 'not-found', count: 0, before: null, after: null });
      expect(await editorData(page)).toBe(LINKED);
      expect(await recorded(page, '__shown')).toEqual([]);
      expect(await recorded(page, '__unlinked')).toEqual([]);

      // And a field with no editor says so, rather than not-found.
      const missing = { elementId: 'edit-nothing-here', url: DEAD, pageUrl: PAGE_URL };
      expect(await asContentScript(page, context, extensionId, { type: 'showRichEditorLink', ...missing }))
        .toEqual({ result: 'no-editor' });
      expect(await asContentScript(page, context, extensionId, { type: 'unlinkRichEditorLink', ...missing }))
        .toEqual({ result: 'no-editor', count: 0, before: null, after: null });
    });

    test('restore refuses after the body changed', async ({ page, context, extensionId, settings }) => {
      await settings({ nodeEditor: false });
      await openSpecialty(page, LINKED);
      const removed = await asContentScript(page, context, extensionId,
        { type: 'unlinkRichEditorLink', elementId: BODY_ID, url: DEAD, pageUrl: PAGE_URL }) as { before: string; after: string };
      // The person types after the removal.
      const typed = UNLINKED + '<p>Typed since.</p>';
      await page.evaluate(([id, html]) => { (window as any).CKEDITOR.instances[id]._data = html; }, [BODY_ID, typed] as const);

      expect(await asContentScript(page, context, extensionId,
        { type: 'restoreRichEditorHtml', elementId: BODY_ID, html: removed.before, expected: removed.after }))
        .toEqual({ result: 'changed' });
      expect(await editorData(page)).toBe(typed);

      // Unchanged since, it restores, into the textarea too.
      await page.evaluate(([id, html]) => { (window as any).CKEDITOR.instances[id]._data = html; }, [BODY_ID, removed.after] as const);
      expect(await asContentScript(page, context, extensionId,
        { type: 'restoreRichEditorHtml', elementId: BODY_ID, html: removed.before, expected: removed.after }))
        .toEqual({ result: 'restored' });
      expect(await editorData(page)).toBe(LINKED);
      expect(await page.locator(`#${BODY_ID}`).inputValue()).toBe(LINKED);
    });

    test('show me outlines again after the body is put back', async ({ page, context, extensionId, settings }) => {
      await settings({ nodeEditor: false });
      await openSpecialty(page, LINKED);
      /** The outline's stylesheets in the editing frame's own document. */
      const styles = () => page.evaluate(id =>
        (window as any).CKEDITOR.instances[id]._native.head.querySelectorAll('style').length, BODY_ID);
      const show = () => asContentScript(page, context, extensionId,
        { type: 'showRichEditorLink', elementId: BODY_ID, url: DEAD, pageUrl: PAGE_URL });

      await show();
      await show();
      expect(await styles()).toBe(1);
      // Undo puts the body back with setData, which rewrites the whole editing frame, head and all.
      const removed = await asContentScript(page, context, extensionId,
        { type: 'unlinkRichEditorLink', elementId: BODY_ID, url: DEAD, pageUrl: PAGE_URL }) as { before: string; after: string };
      await asContentScript(page, context, extensionId,
        { type: 'restoreRichEditorHtml', elementId: BODY_ID, html: removed.before, expected: removed.after });
      expect(await styles()).toBe(0);

      expect(await show()).toEqual({ result: 'shown' });
      expect(await styles()).toBe(1);
    });

    test('matches a relative href on a form edited on the bare host', async ({ page, context, extensionId, settings }) => {
      await settings({ nodeEditor: false });
      await openSpecialty(page, LINKED);

      // Opened on cuimc.columbia.edu, so the page's address has no www., while Varys crawled and
      // reports the www. site: relative links resolve to the bare host and are still the same address.
      const reply = await asContentScript(page, context, extensionId, {
        type: 'showRichEditorLink', elementId: BODY_ID, url: DEAD,
        pageUrl: 'https://cuimc.columbia.edu/specialties/substance-use-disorders',
      });

      expect(reply).toEqual({ result: 'shown' });
      expect((await recorded(page, '__marked') as [string, string][]).map(([href]) => href))
        .toEqual(['/our-faculty', 'https://WWW.cuimc.columbia.edu/our-faculty/#list']);
    });
  });

  /**
   * The "Broken links (N)" section: the page's confirmed broken and moved links from Varys,
   * with Show me and Remove link for the ones in the body. Varys fills; the person presses Save.
   */
  test.describe('broken links in the panel', () => {
    const BODY_ID = 'edit-body-und-0-value';
    const NOT_IN_TEXT = "Not in this page's text; it comes from a listing or block. Ask the web team.";
    const NOT_IN_BODY_NOW = 'Not in the body now. The page may have changed since Varys last checked it.';
    const REMOVED = 'Removed. Press Save to keep it.';
    const DEAD = 'https://www.cuimc.columbia.edu/our-faculty';
    const deadLink = {
      url: DEAD, href: '/our-faculty', text: 'our faculty', in_body: true, sitewide: false,
      state: 'broken', reason: 'not_found', since: '2026-11-01T06:12:00+00:00', suggestion: null,
    };
    const mistyped = {
      url: 'https://www.cuimc.columbia.edu/abuot', href: '/abuot', text: 'about us', in_body: true, sitewide: false,
      state: 'broken', reason: 'not_found', since: null, suggestion: 'https://www.cuimc.columbia.edu/about',
    };
    const movedLink = {
      url: 'https://www.iom.edu/reports', href: 'https://www.iom.edu/reports', text: 'the IOM report', in_body: true,
      sitewide: false, state: 'moved', reason: 'home_redirect', since: '2026-10-20T00:00:00+00:00', suggestion: null,
    };
    const footerLink = {
      url: 'https://www.cuimc.columbia.edu/old-footer', href: '/old-footer', text: 'Old footer link', in_body: false,
      sitewide: false, state: 'broken', reason: 'gone', since: null, suggestion: null,
    };
    const sitewideLink = {
      url: 'https://directory.columbia.edu/find', href: 'https://directory.columbia.edu/find', text: 'Directory',
      in_body: true, sitewide: true, state: 'broken', reason: 'no_such_host', since: null, suggestion: null,
    };
    const LINKED = '<p>See <a href="/our-faculty">our faculty</a> and <a href="https://www.iom.edu/reports">the IOM report</a>.</p>';
    const UNLINKED = '<p>See our faculty and <a href="https://www.iom.edu/reports">the IOM report</a>.</p>';

    const linksAnswer = (links: unknown[], checked = true) => ({ status: 'ok', checked, links });
    /** Varys as in `answering`, with the page's broken links too. */
    const withLinks = (links: VarysAnswer) => (call: VarysCall): VarysAnswer =>
      call.path === '/api/extension/broken-links' ? links : answering(ready())(call);
    const brokenIn = (calls: VarysCall[]) => calls.filter(c => c.path === '/api/extension/broken-links');
    const section = (page: Page, count: number) => panel(page).getByRole('region', { name: `Broken links (${count})`, exact: true });
    const linkRow = (page: Page, count: number, text: string) => section(page, count).getByRole('group', { name: text, exact: true });
    const setBody = (page: Page, html: string) =>
      page.evaluate(([id, h]) => { (window as any).CKEDITOR.instances[id]._data = h; }, [BODY_ID, html] as const);
    const editorData = (page: Page) => page.evaluate(id => (window as any).CKEDITOR.instances[id].getData(), BODY_ID);
    const submit = (page: Page) => Promise.all([
      page.waitForEvent('load'),
      page.evaluate(() => (document.querySelector('#edit-submit') as HTMLElement).click()),
    ]);

    test('lists broken links with words, reason and since', async ({ page, context, settings }) => {
      await settings({ varysConnection: connected, nodeEditor: false });
      const calls = await stubVarys(context, withLinks({ status: 200, body: linksAnswer([deadLink, mistyped]) }));
      await open(page, SPECIALTY);

      const row = linkRow(page, 2, 'our faculty');
      await expect(row.getByText(DEAD, { exact: true })).toBeVisible();
      await expect(row.getByText('Not found (404) · since 1 Nov 2026', { exact: true })).toBeVisible();
      await expect(row.getByRole('button', { name: 'Show me' })).toBeVisible();
      await expect(row.getByRole('button', { name: 'Remove link' })).toBeVisible();
      await expect(linkRow(page, 2, 'about us').getByText('Mistyped: probably meant https://www.cuimc.columbia.edu/about'))
        .toBeVisible();
      // Asked about the same page as the suggestions, alongside them.
      const pageUrlOf = (call: VarysCall) => new URLSearchParams(call.search).get('page_url');
      expect(brokenIn(calls).map(pageUrlOf)).toEqual([pageUrlOf(suggestionsIn(calls)[0])]);
    });

    test('moved links have their own group and are not counted', async ({ page, context, settings }) => {
      await settings({ varysConnection: connected, nodeEditor: false });
      await stubVarys(context, withLinks({ status: 200, body: linksAnswer([deadLink, movedLink]) }));
      await open(page, SPECIALTY);

      const moved = section(page, 1).getByRole('group', { name: 'Probably moved', exact: true });
      const iom = moved.getByRole('group', { name: 'the IOM report', exact: true });
      await expect(iom.getByText('Probably moved: lands on their home page · since 20 Oct 2026')).toBeVisible();
      await expect(iom.getByRole('button', { name: 'Show me' })).toBeVisible();
      await expect(iom.getByRole('button', { name: 'Remove link' })).toBeVisible();
      await expect(moved.getByRole('group', { name: 'our faculty' })).toHaveCount(0);
      await expect(linkRow(page, 1, 'our faculty')).toBeVisible();
    });

    test('remove link unwraps, says press Save, and Undo restores', async ({ page, context, settings }) => {
      await settings({ varysConnection: connected, nodeEditor: false });
      await stubVarys(context, withLinks({ status: 200, body: linksAnswer([deadLink]) }));
      await open(page, SPECIALTY);
      await setBody(page, LINKED);
      const row = linkRow(page, 1, 'our faculty');

      await row.getByRole('button', { name: 'Remove link' }).click();

      await expect(row.getByRole('status')).toHaveText(REMOVED);
      expect(await editorData(page)).toBe(UNLINKED);
      await row.getByRole('button', { name: 'Undo' }).click();
      await expect(row.getByRole('button', { name: 'Remove link' })).toBeVisible();
      expect(await editorData(page)).toBe(LINKED);
      await expect(row.getByText(REMOVED)).toHaveCount(0);
    });

    test('typing after a removal withdraws Undo', async ({ page, context, settings }) => {
      await settings({ varysConnection: connected, nodeEditor: false });
      await stubVarys(context, withLinks({ status: 200, body: linksAnswer([deadLink]) }));
      await open(page, SPECIALTY);
      await setBody(page, LINKED);
      const row = linkRow(page, 1, 'our faculty');
      await row.getByRole('button', { name: 'Remove link' }).click();
      await expect(row.getByRole('button', { name: 'Undo' })).toBeVisible();

      // The person types in the body; CKEditor's frame tells the page nothing of it.
      const typed = UNLINKED + '<p>Typed since.</p>';
      await setBody(page, typed);

      await expect(row.getByRole('button', { name: 'Undo' })).toHaveCount(0);
      await expect(row.getByText(REMOVED)).toBeVisible();
      await expect(row.getByRole('button', { name: 'Remove link' })).toHaveCount(0);
      expect(await editorData(page)).toBe(typed);
    });

    test('a removal is reported as varys_filled broken_link on save', async ({ page, context, settings }) => {
      await settings({ varysConnection: connected, nodeEditor: false });
      const calls = await stubVarys(context, withLinks({ status: 200, body: linksAnswer([deadLink]) }));
      await saveLands(context, SPECIALTY);
      await open(page, SPECIALTY);
      await expect(page.locator('form[data-d7-varys-capture]')).toHaveCount(1);
      await setBody(page, LINKED);

      await linkRow(page, 1, 'our faculty').getByRole('button', { name: 'Remove link' }).click();
      await expect(linkRow(page, 1, 'our faculty').getByText(REMOVED)).toBeVisible();
      await submit(page);

      await expect.poll(() => savesIn(calls).length).toBe(1);
      expect(savesIn(calls)[0].body.varys_filled).toEqual(['broken_link']);
    });

    test('an undone removal is not reported', async ({ page, context, settings }) => {
      await settings({ varysConnection: connected, nodeEditor: false });
      const calls = await stubVarys(context, withLinks({ status: 200, body: linksAnswer([deadLink]) }));
      await saveLands(context, SPECIALTY);
      await open(page, SPECIALTY);
      await expect(page.locator('form[data-d7-varys-capture]')).toHaveCount(1);
      await setBody(page, LINKED);
      const row = linkRow(page, 1, 'our faculty');

      await row.getByRole('button', { name: 'Remove link' }).click();
      await row.getByRole('button', { name: 'Undo' }).click();
      await expect(row.getByRole('button', { name: 'Remove link' })).toBeVisible();
      await submit(page);

      await expect.poll(() => savesIn(calls).length).toBe(1);
      expect(savesIn(calls)[0].body.varys_filled).toEqual([]);
    });

    test('listing or block link has no buttons', async ({ page, context, settings }) => {
      await settings({ varysConnection: connected, nodeEditor: false });
      await stubVarys(context, withLinks({ status: 200, body: linksAnswer([deadLink, footerLink, sitewideLink]) }));
      await open(page, SPECIALTY);
      // Varys saw this one in the body, but it is not there now.
      await setBody(page, '<p>No links here.</p>');

      for (const text of ['Old footer link', 'Directory']) {
        const row = linkRow(page, 3, text);
        await expect(row.getByText(NOT_IN_TEXT)).toBeVisible();
        await expect(row.getByRole('button')).toHaveCount(0);
      }
      // Varys saw it in the body, so it is not from a listing: the body has changed since Varys
      // last checked (removed by hand, a save Varys has not re-read). It says that instead.
      const row = linkRow(page, 3, 'our faculty');
      await row.getByRole('button', { name: 'Show me' }).click();
      await expect(row.getByText(NOT_IN_BODY_NOW)).toBeVisible();
      await expect(row.getByText(NOT_IN_TEXT)).toHaveCount(0);
      await expect(row.getByRole('button')).toHaveCount(0);
    });

    test("the editor's own undo puts the row back, and the save reports no removal", async ({ page, context, settings }) => {
      await settings({ varysConnection: connected, nodeEditor: false });
      const calls = await stubVarys(context, withLinks({ status: 200, body: linksAnswer([deadLink]) }));
      await saveLands(context, SPECIALTY);
      await open(page, SPECIALTY);
      await expect(page.locator('form[data-d7-varys-capture]')).toHaveCount(1);
      await setBody(page, LINKED);
      const row = linkRow(page, 1, 'our faculty');
      await row.getByRole('button', { name: 'Remove link' }).click();
      await expect(row.getByRole('button', { name: 'Undo' })).toBeVisible();

      // Ctrl+Z in CKEditor: the body is exactly what it was before the removal.
      await setBody(page, LINKED);

      await expect(row.getByRole('button', { name: 'Remove link' })).toBeVisible();
      await expect(row.getByText(REMOVED)).toHaveCount(0);
      await submit(page);
      await expect.poll(() => savesIn(calls).length).toBe(1);
      expect(savesIn(calls)[0].body.varys_filled).toEqual([]);
    });

    test('unchecked page shows no section', async ({ page, context, settings }) => {
      await settings({ varysConnection: connected, nodeEditor: false });
      let links: VarysAnswer = { status: 200 };
      const calls = await stubVarys(context, call => (call.path === '/api/extension/broken-links' ? links : answering(ready())(call)));
      const answers: VarysAnswer[] = [
        { status: 200, body: linksAnswer([deadLink], false) },
        { status: 500, body: { detail: 'Internal Server Error' } },
        { status: 200, body: { status: 'not_tracked' } },
        // Checked, and nothing broken: nothing to act on, so no section either.
        { status: 200, body: linksAnswer([]) },
      ];
      for (const [i, answer] of answers.entries()) {
        links = answer;
        await open(page, SPECIALTY);
        await expect.poll(() => brokenIn(calls).length).toBe(i + 1);
        await expect(panel(page).getByRole('list', { name: 'On the page now' })).toBeVisible();
        await page.waitForTimeout(500);
        await expect(panel(page).getByText(/Broken links/)).toHaveCount(0);
      }
      // The same page, checked, with a broken link: the section is there, so its absence above meant something.
      links = { status: 200, body: linksAnswer([deadLink]) };
      await open(page, SPECIALTY);
      await expect(linkRow(page, 1, 'our faculty')).toBeVisible();
    });

    test('nothing saves', async ({ page, context, settings }) => {
      await settings({ varysConnection: connected, nodeEditor: false });
      const calls = await stubVarys(context, withLinks({ status: 200, body: linksAnswer([deadLink]) }));
      await open(page, SPECIALTY);
      const posts: string[] = [];
      page.on('request', r => { if (r.method() === 'POST' && r.url().startsWith(HOST)) posts.push(r.url()); });
      await page.evaluate(() => { (window as any).__shown = []; });
      await setBody(page, LINKED);
      const row = linkRow(page, 1, 'our faculty');

      await row.getByRole('button', { name: 'Show me' }).click();
      await expect.poll(() => page.evaluate(() => (window as any).__shown)).toEqual(['/our-faculty']);
      await row.getByRole('button', { name: 'Remove link' }).click();
      await row.getByRole('button', { name: 'Undo' }).click();
      await expect(row.getByRole('button', { name: 'Remove link' })).toBeVisible();
      await page.waitForTimeout(500);

      expect(posts).toEqual([]);
      expect(savesIn(calls)).toEqual([]);
      expect(page.url()).toBe(SPECIALTY);
    });
  });
});

test.describe('Varys drafts: panel', () => {
  const KEY = 'vxk_' + 'a'.repeat(43);
  const EMAIL = 'x@cumc.columbia.edu';
  const connected = { key: KEY, email: EMAIL, connectedAt: '2026-10-23T12:00:00.000Z' };
  const SITES = { email: EMAIL, user_id: '00000000-0000-0000-0000-000000000001', sites: ['cuimc.columbia.edu'] };
  const LOGGED = {
    save_id: 52, edit_id: 9, outcome: 'logged', change_type: 'new_page', message: 'Logged in Varys as a new page.',
  };

  /** A new News page: Title, a CKEditor body, Summary, the metatags, pathauto, Related Profiles. */
  const FORM = `${HOST}/node/add/news-varys`;
  /** What the panel sends Varys about an add form: the site's address and nothing of the page. */
  const SITE = `${HOST}/`;
  const BODY_ID = 'edit-body-und-0-value';
  const TITLE = '[name="title_field[und][0][value]"]';
  const SUMMARY = '[name="field_summary[und][0][value]"]';
  const META_TITLE = '[name="metatags[und][title][value]"]';
  const META_DESCRIPTION = '[name="metatags[und][description][value]"]';
  const PATHAUTO = '[name="path[pathauto]"]';
  const ALIAS_BOX = '[name="path[alias]"]';
  const PROFILE_ROWS = '[name^="field_cola_cups_profiles[und]"][name$="[target_id]"]';
  const FIRST_PROFILE = '[name="field_cola_cups_profiles[und][0][target_id]"]';
  /** The search title field's own pattern, as the fixture holds it. */
  const META_PATTERN = '[current-page:title] | [site:name]';
  /** The callout's three parts, as the editor's own rules spell them: the box, its title, its content. */
  const CALLOUT_RULES = [
    'aside(ck-callout,ck-callout--background-sky,ck-callout--center)[aria-labelledby]',
    'h2(ck-callout__title)[id]',
    'div(ck-callout__content)',
  ];

  const NOTHING_SAVED = "Nothing is saved: review, then press Drupal's own Save.";
  const EXPIRED = 'Your Varys connection has expired. Reconnect from the extension menu.';
  const UNREACHABLE = "Varys couldn't be reached, so nothing changed. Try again in a moment.";
  const NOT_FOUND = 'That draft is no longer available in Varys.';
  const UNDO_LASTS = 'Undo lasts until this page reloads (Preview or Save).';
  const ALREADY_HOLDS = 'The body already holds this draft.';
  const FILL_FAILED = "This field couldn't be filled, so nothing changed.";
  const BODY_LINE = 'Overview box (2 points), then the draft: 1,240 words · 4 headings · 2 lists · 3 links';
  const DROPPED = "Tables (1) and images (2) aren't carried over; add them in Drupal.";

  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  const LIST = {
    status: 'ok',
    drafts: [
      { id: 'job-1', title: 'Heart failure explained', made_at: ago(2 * 86_400_000) },
      { id: 'job-2', title: 'Asthma in adults', made_at: ago(5 * 3_600_000) },
    ],
  };
  const ROE = { name: 'Jane Roe', status: 'matched', full_name: 'Jane Q. Roe, MD', source: 'quoted', exact: true };
  const ROE_KEY = 'Jane Q. Roe, MD (9001)';
  const READY = {
    status: 'ready',
    id: 'job-1',
    title: 'Heart failure: what to know',
    label: 'Heart failure explained',
    made_at: ago(2 * 86_400_000),
    body_html: '<h2>Symptoms</h2><p>Shortness of breath &amp; swelling.</p>',
    overview_bullets: ['What heart failure is', 'How it is treated & managed'],
    summary: 'What heart failure is, and how our specialists treat it.',
    meta_title: 'Heart failure: symptoms and care',
    doctors: [ROE],
    dropped: { tables: 1, images: 2 },
    counts: { words: 1240, headings: 4, lists: 2, links: 3 },
  };
  const ITEMS = '<ul><li>What heart failure is</li><li>How it is treated &amp; managed</li></ul>';
  const CALLOUT = '<aside aria-labelledby="ck-callout--1000" class="ck-callout ck-callout--background-sky ck-callout--center">'
    + '<h2 class="ck-callout__title" id="ck-callout--1000">Overview</h2>'
    + `<div class="ck-callout__content">${ITEMS}</div></aside>`;
  const PLAIN_OVERVIEW = `<h2>Overview</h2>${ITEMS}`;
  /** What the fixture's CKEditor makes of markup it is given (see its own comment). */
  const normalised = (html: string) => html.replace(/></g, '>\n<');

  /** Varys tracking cuimc.columbia.edu, with the list and the draft as a test gives them. */
  const varys = (over: { drafts?: VarysAnswer; draft?: VarysAnswer; sites?: string[] } = {}) =>
    (call: VarysCall): VarysAnswer => {
      if (call.path === '/api/extension/connection') return { status: 200, body: { ...SITES, sites: over.sites ?? SITES.sites } };
      if (call.path === '/api/extension/drafts') return over.drafts ?? { status: 200, body: LIST };
      if (call.path.startsWith('/api/extension/drafts/')) return over.draft ?? { status: 200, body: READY };
      if (call.path === '/api/extension/saves') return { status: 200, body: LOGGED };
      return { status: 404, body: { detail: 'Not Found' } };
    };
  const ready = (over: Record<string, unknown>): VarysAnswer => ({ status: 200, body: { ...READY, ...over } });
  const listsIn = (calls: VarysCall[]) => calls.filter(c => c.path === '/api/extension/drafts');

  /**
   * The site's own Related Profiles lookup, answering from `people` (name → the keys Drupal
   * would offer) and recording every name it was asked about. Anything else is answered empty.
   */
  const directory = async (context: BrowserContext, people: Record<string, Record<string, string> | 'fail'>) => {
    const asked: string[] = [];
    await context.route('**cuimc.columbia.edu/index.php**cola_cups_profiles**', route => {
      const url = decodeURIComponent(route.request().url());
      const name = url.slice(url.lastIndexOf('/') + 1);
      asked.push(name);
      const answer = people[name] ?? {};
      if (answer === 'fail') return route.fulfill({ status: 500, contentType: 'text/html', body: 'Error' });
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(answer) });
    });
    return asked;
  };
  const roeOnly = { 'Jane Q. Roe, MD': { [ROE_KEY]: 'Jane Q. Roe, MD' } };

  /** Listens in the service worker for the messages a content script sends it. */
  const listenInWorker = async (context: BrowserContext) => {
    const [worker] = context.serviceWorkers();
    await worker.evaluate(() => {
      const w = self as unknown as { __seen: unknown[] };
      w.__seen = [];
      chrome.runtime.onMessage.addListener(message => {
        if (message?.type) w.__seen.push(message);
        return false;
      });
    });
    return () => worker.evaluate(() => (self as unknown as { __seen: any[] }).__seen);
  };

  const panel = (page: Page) => page.locator('[data-varys-draft-panel]');
  const row = (page: Page, name: string) => panel(page).getByRole('group', { name, exact: true });
  const fillButton = (page: Page) => panel(page).getByRole('button', { name: /^Fill/ });

  const open = async (page: Page) => {
    await page.goto(FORM);
    await expect(panel(page)).toHaveCount(1, { timeout: OVERLAY_MOUNT_TIMEOUT });
  };
  const pick = async (page: Page, title = 'Heart failure explained') => {
    await panel(page).getByRole('button', { name: new RegExp(title) }).click();
    await expect(fillButton(page)).toBeVisible({ timeout: RICH_EDITOR_TIMEOUT });
  };
  const fill = async (page: Page) => {
    await fillButton(page).click();
    await expect(panel(page).getByText(NOTHING_SAVED)).toBeVisible();
    await expect(fillButton(page)).toHaveCount(0);
  };
  const editorData = (page: Page) =>
    page.evaluate(id => (window as any).CKEDITOR.instances[id].getData() as string, BODY_ID);
  /** Lets this page's editor keep the Overview callout, as a site whose filter allows it does. */
  const allowCallout = (page: Page, rules: string[] = CALLOUT_RULES) =>
    page.evaluate(list => (window as any).__ckAllows.push(...list), rules);

  /** Presses Save as draft, waits for the post, and returns what the page told the worker. */
  const save = async (page: Page, seen: () => Promise<any[]>) => {
    await Promise.all([
      page.waitForRequest(r => r.method() === 'POST' && r.url() === FORM),
      page.evaluate(() => (document.querySelector('#edit-submit') as HTMLElement).click()),
    ]);
    await expect.poll(async () => (await seen()).filter(m => m.type === 'varysSubmit').length).toBe(1);
    return (await seen()).find(m => m.type === 'varysSubmit');
  };

  test('panel lists drafts only for a tracked site with drafts', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    const calls = await stubVarys(context, varys());
    await open(page);

    const first = panel(page).getByRole('button', { name: /Heart failure explained/ });
    await expect(first).toBeVisible();
    await expect(first).toContainText('made 2 days ago');
    await expect(panel(page).getByRole('button', { name: /Asthma in adults/ })).toContainText('made 5 hours ago');
    await expect(panel(page).getByRole('link', { name: 'Open Draft Assistant' }))
      .toHaveAttribute('href', 'https://varys-wine.vercel.app/draft-assistant');
    await expect(panel(page).getByText(NOTHING_SAVED)).toBeVisible();

    // The site's address, and nothing of the page, went to Varys; no draft was fetched yet.
    expect(listsIn(calls).map(c => c.search)).toEqual(['?page_url=' + encodeURIComponent(SITE)]);
    expect(calls.filter(c => c.path.startsWith('/api/extension/drafts/'))).toEqual([]);
    expect(await page.inputValue(TITLE)).toBe('');
  });

  for (const [label, over] of [
    ['the person has no drafts for the site', { drafts: { status: 200, body: { status: 'ok', drafts: [] } } }],
    ['Varys says the site is not tracked', { drafts: { status: 200, body: { status: 'not_tracked' } } }],
    ['Varys cannot be reached', { drafts: 'abort' }],
    ['Varys answers with an error', { drafts: { status: 503, body: { detail: 'Database unavailable.' } } }],
  ] as [string, { drafts: VarysAnswer }][]) {
    test(`no panel when ${label}`, async ({ page, context, settings }) => {
      await settings({ varysConnection: connected, nodeEditor: false });
      const calls = await stubVarys(context, varys(over));
      await page.goto(FORM);

      await expect.poll(() => listsIn(calls).length).toBe(1);
      await page.waitForTimeout(500);
      await expect(panel(page)).toHaveCount(0);
    });
  }

  test('no panel, and no drafts asked for, on a site Varys does not track', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    const calls = await stubVarys(context, varys({ sites: ['nursing.columbia.edu'] }));
    await page.goto(FORM);

    await expect.poll(() => calls.filter(c => c.path === '/api/extension/connection').length).toBe(1);
    await page.waitForTimeout(500);
    await expect(panel(page)).toHaveCount(0);
    expect(calls.filter(c => c.path.startsWith('/api/extension/drafts'))).toEqual([]);
  });

  test("an existing page's edit form never asks for drafts", async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    const calls = await stubVarys(context, varys());
    await page.goto(`${HOST}/node/23110/edit`);

    // The suggestions panel's own question is the sign this page has done its asking.
    await expect.poll(() => calls.filter(c => c.path.startsWith('/api/extension/suggestions')).length).toBe(1);
    await page.waitForTimeout(500);
    expect(calls.filter(c => c.path.startsWith('/api/extension/drafts'))).toEqual([]);
    await expect(panel(page)).toHaveCount(0);
  });

  test('nothing is requested while disconnected', async ({ page, context, settings }) => {
    await settings({ nodeEditor: false });
    const calls = await stubVarys(context, varys());
    const seen = await listenInWorker(context);
    await page.goto(FORM);

    // The page asked whether it is connected and was told no: the check ran.
    await expect.poll(async () => (await seen()).some(m => m.type === 'varysStatus')).toBe(true);
    await page.waitForTimeout(500);
    await expect(panel(page)).toHaveCount(0);
    expect(calls).toEqual([]);
    expect((await seen()).filter(m =>
      ['varysSiteTracked', 'varysDrafts', 'varysDraft', 'richEditorAllows', 'readRichEditor'].includes(m.type))).toEqual([]);
  });

  test('a key Varys refuses shows the reconnect copy and nothing else', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    await stubVarys(context, varys({ drafts: { status: 401, body: { detail: 'This key has expired.' } } }));
    await open(page);

    await expect(panel(page).getByText(EXPIRED)).toBeVisible();
    await expect(panel(page).getByRole('button', { name: /Heart failure/ })).toHaveCount(0);
    await expect(panel(page).getByRole('link')).toHaveCount(0);
    await expect(panel(page).getByText(NOTHING_SAVED)).toHaveCount(0);
  });

  test('an already-expired key shows the reconnect copy, and asks Varys nothing', async ({ page, context, settings }) => {
    await settings({ varysConnection: { ...connected, expired: true }, nodeEditor: false });
    const calls = await stubVarys(context, varys());
    await open(page);

    await expect(panel(page).getByText(EXPIRED, { exact: true })).toBeVisible();
    await expect(panel(page).getByRole('button', { name: /Heart failure/ })).toHaveCount(0);
    await expect(panel(page).getByRole('link')).toHaveCount(0);
    await expect(panel(page).getByText(NOTHING_SAVED)).toHaveCount(0);
    expect(calls).toEqual([]);
  });

  test('an already-expired key on a site the last list does not track shows no panel, and asks nothing', async ({ page, context, settings }) => {
    await settings({ varysConnection: { ...connected, expired: true }, nodeEditor: false });
    const calls = await stubVarys(context, varys());
    // The list of sites Varys last gave this person, two days old: a dead key never refreshes it.
    await context.serviceWorkers()[0].evaluate(email => chrome.storage.session.set({
      varysSites: { email, sites: ['nursing.columbia.edu'], fetchedAt: Date.now() - 2 * 86_400_000 },
    }), EMAIL);
    const seen = await listenInWorker(context);
    await page.goto(FORM);

    await expect.poll(async () => (await seen()).some(m => m.type === 'varysDrafts')).toBe(true);
    await page.waitForTimeout(500);
    await expect(panel(page)).toHaveCount(0);
    expect(calls).toEqual([]);
  });

  test('fill writes title, summary, search title, body with the callout box and one matched doctor', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    const calls = await stubVarys(context, varys());
    const asked = await directory(context, roeOnly);
    await open(page);
    await allowCallout(page);
    await pick(page);

    // What will be filled, field by field, each ticked.
    expect(calls.filter(c => c.path.startsWith('/api/extension/drafts/')).map(c => c.path + c.search))
      .toEqual(['/api/extension/drafts/job-1?page_url=' + encodeURIComponent(SITE)]);
    await expect(row(page, 'Title')).toContainText('Heart failure: what to know');
    await expect(row(page, 'Body').getByText(BODY_LINE, { exact: true })).toBeVisible();
    await expect(row(page, 'Body').getByText(DROPPED, { exact: true })).toBeVisible();
    await expect(row(page, 'Summary')).toContainText(READY.summary);
    // As it will be written: the field's site-name token kept after it.
    await expect(row(page, 'Search result title')).toContainText('Heart failure: symptoms and care | [site:name]');
    for (const name of ['Title', 'Body', 'Summary', 'Search result title']) {
      await expect(row(page, name).getByRole('checkbox')).toBeChecked();
    }
    await expect(row(page, 'Related Profiles').getByRole('checkbox', { name: 'Jane Q. Roe, MD', exact: true })).toBeChecked();
    await expect(panel(page).getByText(NOTHING_SAVED)).toBeVisible();
    await expect(panel(page).getByText(UNDO_LASTS)).toHaveCount(0);

    await fill(page);
    // Undo's records live in this page, so the panel says how long Undo lasts.
    await expect(panel(page).getByText(UNDO_LASTS, { exact: true })).toBeVisible();

    expect(await page.inputValue(TITLE)).toBe('Heart failure: what to know');
    expect(await page.inputValue(SUMMARY)).toBe(READY.summary);
    expect(await page.inputValue(META_TITLE)).toBe('Heart failure: symptoms and care | [site:name]');
    // The description is left following Summary.
    expect(await page.inputValue(META_DESCRIPTION)).toBe('[node:summary]');
    await expect.poll(() => editorData(page)).toBe(normalised(CALLOUT + READY.body_html));
    expect(await page.inputValue(FIRST_PROFILE)).toBe(ROE_KEY);
    expect(await page.locator(PROFILE_ROWS).count()).toBe(1);
    expect(asked).toEqual(['Jane Q. Roe, MD']);
    // A new page's address is Drupal's to make, and is left exactly as it was.
    expect(await page.isChecked(PATHAUTO)).toBe(true);
    expect(await page.inputValue(ALIAS_BOX)).toBe('');
    expect(await page.isDisabled(ALIAS_BOX)).toBe(true);

    for (const name of ['Title', 'Body', 'Summary', 'Search result title']) {
      await expect(row(page, name).getByText('Filled', { exact: true })).toBeVisible();
      await expect(row(page, name).getByRole('button', { name: 'Undo' })).toBeVisible();
    }
    await expect(row(page, 'Related Profiles')).toContainText('Added');
    // Nothing was saved or submitted: the page is still the form, unposted.
    expect(page.url()).toBe(FORM);
    expect(await page.inputValue(TITLE)).toBe('Heart failure: what to know');
  });

  for (const [label, editorCannotSay] of [['refuses', false], ['cannot say whether it keeps', true]] as const) {
    test(`fallback overview when filter.check ${label} the callout`, async ({ page, context, settings }) => {
      await settings({ varysConnection: connected, nodeEditor: false });
      await stubVarys(context, varys());
      await directory(context, roeOnly);
      await open(page);
      if (editorCannotSay) {
        await page.evaluate(id => { delete (window as any).CKEDITOR.instances[id].filter; }, BODY_ID);
      }
      await pick(page);
      await fill(page);

      await expect.poll(() => editorData(page)).toBe(normalised(PLAIN_OVERVIEW + READY.body_html));
      expect(await editorData(page)).not.toContain('<aside');
    });
  }

  for (const [label, missing] of [
    ['the callout\'s title', CALLOUT_RULES[1]],
    ['the callout\'s content', CALLOUT_RULES[2]],
    ['the box itself', CALLOUT_RULES[0]],
  ] as const) {
    test(`fallback overview when the editor keeps all of the callout but ${label}`, async ({ page, context, settings }) => {
      await settings({ varysConnection: connected, nodeEditor: false });
      await stubVarys(context, varys());
      await directory(context, roeOnly);
      const seen = await listenInWorker(context);
      await open(page);
      await allowCallout(page, CALLOUT_RULES.filter(rule => rule !== missing));
      await pick(page);
      await fill(page);

      await expect.poll(() => editorData(page)).toBe(normalised(PLAIN_OVERVIEW + READY.body_html));
      expect(await editorData(page)).not.toContain('<aside');
      // Every part was asked about, by the editor's own rule text.
      const asked = (await seen()).filter(m => m.type === 'richEditorAllows').map(m => m.rule);
      expect([...asked].sort()).toEqual([...CALLOUT_RULES].sort());
    });
  }

  test('undo restores each field', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    await stubVarys(context, varys());
    await directory(context, roeOnly);
    const seen = await listenInWorker(context);
    await open(page);
    // What the person had written before choosing the draft: filling replaces it, Undo puts it back.
    await page.fill(TITLE, 'My own title');
    await page.fill(SUMMARY, 'My own summary.');
    await page.evaluate(id => { (window as any).CKEDITOR.instances[id]._data = '<p>Typed first.</p>'; }, BODY_ID);
    await allowCallout(page);
    await pick(page);
    await fill(page);
    await expect(row(page, 'Related Profiles')).toContainText('Added');
    await expect.poll(() => editorData(page)).toBe(normalised(CALLOUT + READY.body_html));

    await row(page, 'Title').getByRole('button', { name: 'Undo' }).click();
    expect(await page.inputValue(TITLE)).toBe('My own title');
    await row(page, 'Summary').getByRole('button', { name: 'Undo' }).click();
    expect(await page.inputValue(SUMMARY)).toBe('My own summary.');
    await row(page, 'Search result title').getByRole('button', { name: 'Undo' }).click();
    expect(await page.inputValue(META_TITLE)).toBe(META_PATTERN);
    await row(page, 'Body').getByRole('button', { name: 'Undo' }).click();
    await expect.poll(() => editorData(page)).toBe('<p>Typed first.</p>');
    await row(page, 'Related Profiles').getByRole('button', { name: 'Undo' }).click();
    expect(await page.inputValue(FIRST_PROFILE)).toBe('');

    for (const name of ['Title', 'Body', 'Summary', 'Search result title', 'Related Profiles']) {
      await expect(row(page, name)).toContainText('Undone');
    }
    await expect(panel(page).getByRole('button', { name: 'Undo' })).toHaveCount(0);
    expect(await page.isChecked(PATHAUTO)).toBe(true);

    // Put back, so the save reports nothing as filled from Varys.
    const message = await save(page, seen);
    expect(message.varysFilled).toEqual([]);
  });

  test('a field changed after the fill is the person\'s: Undo leaves it alone', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    await stubVarys(context, varys());
    await directory(context, roeOnly);
    await open(page);
    await pick(page);
    await fill(page);
    await expect.poll(() => editorData(page)).toBe(normalised(PLAIN_OVERVIEW + READY.body_html));

    // Typed over the search title: its Undo goes.
    await page.fill(META_TITLE, 'Typed by hand');
    await expect(row(page, 'Search result title').getByRole('button', { name: 'Undo' })).toHaveCount(0);
    await expect(row(page, 'Title').getByRole('button', { name: 'Undo' })).toBeVisible();

    // Edited in the editor: Undo finds the body changed and does not overwrite it.
    await page.evaluate(id => { (window as any).CKEDITOR.instances[id]._data = '<p>Edited since.</p>'; }, BODY_ID);
    await row(page, 'Body').getByRole('button', { name: 'Undo' }).click();
    await expect(row(page, 'Body')).toContainText("You've changed the body since it was filled, so Undo left it as it is.");
    await expect(row(page, 'Body').getByRole('button', { name: 'Undo' })).toHaveCount(0);
    expect(await editorData(page)).toBe('<p>Edited since.</p>');
    expect(await page.inputValue(META_TITLE)).toBe('Typed by hand');
  });

  test('save carries varys_filled body and related_profiles', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    await stubVarys(context, varys());
    await directory(context, roeOnly);
    const seen = await listenInWorker(context);
    await open(page);
    await expect(page.locator('form.node-form[data-d7-varys-capture]')).toHaveCount(1);
    await allowCallout(page);
    await pick(page);
    await fill(page);
    await expect(row(page, 'Related Profiles')).toContainText('Added');

    const message = await save(page, seen);
    expect(message.isNew).toBe(true);
    expect(message.varysFilled).toEqual(['body', 'meta_description', 'meta_title', 'related_profiles', 'title']);
  });

  test('re-filling a body that already holds this draft says so, and the save reports it', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    await stubVarys(context, varys());
    await directory(context, roeOnly);
    const seen = await listenInWorker(context);
    await open(page);
    // The body as an earlier fill of this same draft left it (say, before a Preview reloaded the form).
    const held = normalised(PLAIN_OVERVIEW + READY.body_html);
    await page.evaluate(([id, html]) => { (window as any).CKEDITOR.instances[id]._data = html; }, [BODY_ID, held] as const);
    await pick(page);
    await fill(page);

    const body = row(page, 'Body');
    await expect(body).toContainText(ALREADY_HOLDS);
    await expect(body).toContainText('Filled');
    await expect(body.getByText(FILL_FAILED)).toHaveCount(0);
    await expect(body.getByRole('button', { name: 'Undo' })).toHaveCount(0);
    expect(await editorData(page)).toBe(held);

    const message = await save(page, seen);
    expect(message.varysFilled).toContain('body');
  });

  test('a body the editor never takes is said to be unfilled, put back, and not reported', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    await stubVarys(context, varys());
    await directory(context, roeOnly);
    const seen = await listenInWorker(context);
    await open(page);
    await page.evaluate(id => {
      const editor = (window as any).CKEDITOR.instances[id];
      editor._data = '<p>Typed first.</p>';
      // An editor that takes nothing it is given.
      editor.setData = () => undefined;
    }, BODY_ID);
    await pick(page);
    await fill(page);

    const body = row(page, 'Body');
    await expect(body).toContainText(FILL_FAILED);
    await expect(body).toContainText('Not filled');
    await expect(body.getByText(ALREADY_HOLDS)).toHaveCount(0);
    await expect(body.getByRole('button', { name: 'Undo' })).toHaveCount(0);
    expect(await editorData(page)).toBe('<p>Typed first.</p>');
    // The textarea, which the editor writes over on Save, is put back too.
    expect(await page.evaluate(id => (document.getElementById(id) as HTMLTextAreaElement).value, BODY_ID))
      .toBe('<p>Typed first.</p>');

    const message = await save(page, seen);
    expect(message.varysFilled).not.toContain('body');
  });

  test('only an exact quoted match starts ticked, and a doctor not matched is never added', async ({ page, context, settings }) => {
    const doctors = [
      ROE,
      { name: 'Dr. Smith', status: 'matched', full_name: 'John A. Smith, MD', source: 'quoted', exact: false },
      { name: 'Ana Lee', status: 'matched', full_name: 'Ana Lee, MD, PhD', source: 'topic', exact: true },
      { name: 'Dr. Patel', status: 'ambiguous', full_name: null, source: 'quoted', exact: false },
      { name: 'Bob Stone', status: 'not_matched', full_name: null, source: 'quoted', exact: false },
    ];
    await settings({ varysConnection: connected, nodeEditor: false });
    await stubVarys(context, varys({ draft: ready({ doctors }) }));
    // The site would find every one of them, so only the tickboxes decide.
    const asked = await directory(context, {
      ...roeOnly,
      'John A. Smith, MD': { 'John A. Smith, MD (11)': 'John A. Smith, MD' },
      'Ana Lee, MD, PhD': { 'Ana Lee, MD, PhD (12)': 'Ana Lee, MD, PhD' },
      'Dr. Patel': { 'Dr. Patel (13)': 'Dr. Patel' },
      'Bob Stone': { 'Bob Stone (14)': 'Bob Stone' },
    });
    await open(page);
    await pick(page);

    const profiles = row(page, 'Related Profiles');
    await expect(profiles.getByRole('checkbox', { name: 'Jane Q. Roe, MD', exact: true })).toBeChecked();
    await expect(profiles.getByRole('checkbox', { name: 'John A. Smith, MD — quoted as “Dr. Smith”', exact: true }))
      .not.toBeChecked();
    await expect(profiles.getByRole('checkbox', { name: 'Ana Lee, MD, PhD (suggested by topic)', exact: true }))
      .not.toBeChecked();
    await expect(profiles.getByText('Quoted, not matched — add by hand: Dr. Patel', { exact: true })).toBeVisible();
    await expect(profiles.getByText('Quoted, not matched — add by hand: Bob Stone', { exact: true })).toBeVisible();
    await expect(profiles.getByRole('checkbox')).toHaveCount(3);

    await fill(page);
    await expect(profiles).toContainText('Added');
    expect(asked).toEqual(['Jane Q. Roe, MD']);
    expect(await page.locator(PROFILE_ROWS).count()).toBe(1);
    expect(await page.inputValue(FIRST_PROFILE)).toBe(ROE_KEY);
    await expect(profiles.getByText('Quoted, not matched — add by hand: Dr. Patel', { exact: true })).toBeVisible();
    await expect(profiles.getByText('Quoted, not matched — add by hand: Bob Stone', { exact: true })).toBeVisible();
  });

  test('a ticked doctor the person chose is the one looked up', async ({ page, context, settings }) => {
    const smith = { name: 'Dr. Smith', status: 'matched', full_name: 'John A. Smith, MD', source: 'quoted', exact: false };
    await settings({ varysConnection: connected, nodeEditor: false });
    await stubVarys(context, varys({ draft: ready({ doctors: [ROE, smith] }) }));
    const asked = await directory(context, { ...roeOnly, 'John A. Smith, MD': { 'John A. Smith, MD (11)': 'John A. Smith, MD' } });
    await open(page);
    await pick(page);

    const profiles = row(page, 'Related Profiles');
    await profiles.getByRole('checkbox', { name: 'Jane Q. Roe, MD', exact: true }).uncheck();
    await profiles.getByRole('checkbox', { name: 'John A. Smith, MD — quoted as “Dr. Smith”', exact: true }).check();
    await fill(page);

    await expect(profiles).toContainText('Added');
    expect(asked).toEqual(['John A. Smith, MD']);
    expect(await page.inputValue(FIRST_PROFILE)).toBe('John A. Smith, MD (11)');
  });

  for (const [label, answer, copy] of [
    ['the site has no such profile', {}, 'Not found in Related Profiles — add by hand'],
    ['the site has two with that name', { [ROE_KEY]: 'Jane Q. Roe, MD', 'Jane Q. Roe, MD (9002)': 'Jane Q. Roe, MD' },
      'More than one match — add by hand'],
    ['the site cannot be asked', 'fail', "Couldn't check — add by hand"],
  ] as [string, Record<string, string> | 'fail', string][]) {
    test(`when ${label}, nobody is added, the panel says so, and the save does not claim it`, async ({ page, context, settings }) => {
      await settings({ varysConnection: connected, nodeEditor: false });
      await stubVarys(context, varys());
      await directory(context, { 'Jane Q. Roe, MD': answer });
      const seen = await listenInWorker(context);
      await open(page);
      await pick(page);
      await fill(page);

      await expect(row(page, 'Related Profiles')).toContainText(copy);
      await expect(row(page, 'Related Profiles').getByRole('button', { name: 'Undo' })).toHaveCount(0);
      expect(await page.inputValue(FIRST_PROFILE)).toBe('');
      const message = await save(page, seen);
      expect(message.varysFilled).not.toContain('related_profiles');
    });
  }

  test('a doctor already in Related Profiles is said to be, and is not added twice', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    await stubVarys(context, varys());
    const asked = await directory(context, roeOnly);
    await open(page);
    await page.fill(FIRST_PROFILE, ROE_KEY);
    await pick(page);
    await fill(page);

    await expect(row(page, 'Related Profiles')).toContainText('Already in Related Profiles');
    expect(asked).toEqual([]);
    expect(await page.locator(PROFILE_ROWS).count()).toBe(1);
  });

  test('the over-limit Summary tickbox is disabled, and the fill leaves Summary alone', async ({ page, context, settings }) => {
    const long = 'Heart failure means the heart cannot pump as well as it should. '.repeat(7).trim();
    await settings({ varysConnection: connected, nodeEditor: false });
    await stubVarys(context, varys({ draft: ready({ summary: long }) }));
    await directory(context, roeOnly);
    await open(page);
    await pick(page);

    const summary = row(page, 'Summary');
    await expect(summary.getByRole('checkbox')).toBeDisabled();
    await expect(summary.getByRole('checkbox')).not.toBeChecked();
    await expect(summary).toContainText(`Too long for Summary (${long.length} characters; the limit is 380).`);

    await fill(page);
    expect(await page.inputValue(SUMMARY)).toBe('');
    await expect(summary).toContainText('Not filled');
    // The rest went in.
    expect(await page.inputValue(TITLE)).toBe('Heart failure: what to know');
  });

  test('a draft with no confirmed title shows no Title row, and its label is never written', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    await stubVarys(context, varys({ draft: ready({ title: null, doctors: null }) }));
    await open(page);
    await pick(page);

    await expect(row(page, 'Title')).toHaveCount(0);
    await expect(row(page, 'Body')).toBeVisible();
    // Doctors Varys could not check: said, and nothing to tick.
    await expect(row(page, 'Related Profiles')).toContainText("Varys couldn't check the quoted doctors.");
    await expect(row(page, 'Related Profiles').getByRole('checkbox')).toHaveCount(0);

    await fill(page);
    expect(await page.inputValue(TITLE)).toBe('');
    expect(await page.inputValue(SUMMARY)).toBe(READY.summary);
    await expect.poll(() => editorData(page)).toBe(normalised(PLAIN_OVERVIEW + READY.body_html));
  });

  test('not_found returns to the list and says the draft is gone', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    await stubVarys(context, varys({ draft: { status: 404, body: { detail: "Varys can't find that draft." } } }));
    await open(page);
    await panel(page).getByRole('button', { name: /Heart failure explained/ }).click();

    await expect(panel(page).getByText(NOT_FOUND, { exact: true })).toBeVisible();
    await expect(panel(page).getByRole('button', { name: /Asthma in adults/ })).toBeVisible();
    await expect(panel(page).getByRole('button', { name: /Heart failure explained/ })).toHaveCount(0);
    await expect(fillButton(page)).toHaveCount(0);
    expect(await page.inputValue(TITLE)).toBe('');
  });

  test('a draft Varys cannot be reached for stays in the list, to try again', async ({ page, context, settings }) => {
    await settings({ varysConnection: connected, nodeEditor: false });
    let draft: VarysAnswer = 'abort';
    await stubVarys(context, call => call.path.startsWith('/api/extension/drafts/') ? draft : varys()(call));
    await open(page);
    await panel(page).getByRole('button', { name: /Heart failure explained/ }).click();

    await expect(panel(page).getByText(UNREACHABLE, { exact: true })).toBeVisible();
    draft = { status: 200, body: READY };
    await pick(page);
    await expect(row(page, 'Title')).toContainText('Heart failure: what to know');
  });
});
