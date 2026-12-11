import type { NodeRedirects, RedirectRow } from './types';

/**
 * Reads the Redirect module's "URL redirects" tab off a node form.
 *
 * The tab holds no form controls: a table of the redirects that point at this node, each
 * with Edit and Delete links, and an "Add URL redirect" link. The field walker collects
 * controls, so this tab produced no field and the editor had nowhere to show it. It is
 * read separately, as the links and rows Drupal drew.
 *
 * Returns null when the form has no such tab (no Redirect module, an add form, or no
 * "administer redirects" permission), which is different from a tab with no redirects
 * in it: that one still offers Add.
 */
export function readRedirects(form: HTMLFormElement): NodeRedirects | null {
  const pane = form.querySelector<HTMLElement>('fieldset#edit-redirect, fieldset.redirect-list');
  if (!pane) return null;

  const add = pane.querySelector<HTMLAnchorElement>('ul.action-links a[href]');

  /**
   * The table with a body. Drupal's tableheader.js clones the header into a second,
   * body-less `table.sticky-header` above the real one, which also has `redirect-list`
   * on some themes; taking the one with a tbody skips the clone.
   */
  const table = Array.from(pane.querySelectorAll('table')).find(t => t.tBodies.length > 0) ?? null;

  const rows: RedirectRow[] = [];
  let emptyText = '';

  if (table) {
    const headers = Array.from(table.tHead?.rows[0]?.cells ?? []).map(cell => text(cell).toLowerCase());
    const column = (pattern: RegExp, fallback: number) => {
      const found = headers.findIndex(h => pattern.test(h));
      return found === -1 ? fallback : found;
    };
    const fromCol = column(/^(from|source)/, 0);
    const statusCol = column(/^status/, 1);
    const typeCol = column(/^type|redirect status/, 2);

    for (const tr of Array.from(table.tBodies[0].rows)) {
      const empty = tr.querySelector('td.empty');
      if (empty || (tr.cells.length === 1 && tr.cells[0].colSpan > 1)) {
        emptyText = text(empty ?? tr.cells[0]);
        continue;
      }
      const cells = Array.from(tr.cells);
      const fromCell = cells[fromCol];
      if (!fromCell) continue;
      const status = text(cells[statusCol]);
      rows.push({
        from: text(fromCell),
        fromHref: fromCell.querySelector('a')?.getAttribute('href') ?? '',
        status,
        // The row class is Drupal's own verdict; the cell text is a fallback for themes that drop it.
        enabled: tr.classList.contains('redirect-disabled')
          ? false
          : tr.classList.contains('redirect-enabled') || !/disabled/i.test(status),
        type: text(cells[typeCol]),
        editHref: linkIn(tr, 'edit', /^edit$/i),
        deleteHref: linkIn(tr, 'delete', /^delete$/i),
      });
    }
  }

  return {
    addHref: add?.getAttribute('href') ?? '',
    emptyText,
    rows,
  };
}

function text(el: Element | null | undefined): string {
  return (el?.textContent ?? '').replace(/\s+/g, ' ').trim();
}

/** An operation link, by Drupal's `li.<op>` class first and its words second. */
function linkIn(row: Element, op: string, words: RegExp): string {
  const byClass = row.querySelector<HTMLAnchorElement>(`li.${op} a[href]`);
  if (byClass) return byClass.getAttribute('href') ?? '';
  const byWords = Array.from(row.querySelectorAll<HTMLAnchorElement>('a[href]')).find(a => words.test(text(a)));
  return byWords?.getAttribute('href') ?? '';
}

/**
 * Where a Redirect module link should go when opened from the editor.
 *
 * The editor opens these in a new tab, so typing on this form is never lost to a click —
 * Drupal's own tab navigates away from the form. Drupal's `destination` would then send
 * that new tab back to a second copy of this node's edit form, so it is dropped: Drupal
 * finishes on its redirect list instead, which shows the saved redirect.
 */
export function redirectLinkForNewTab(href: string, base: string = window.location.href): string {
  if (!href) return '';
  const url = new URL(href, base);
  url.searchParams.delete('destination');
  return url.toString();
}
