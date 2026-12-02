import React, { useState, useMemo, useCallback } from 'react';
import { ChevronRight, ChevronUp, ChevronDown, Check } from 'lucide-react';
import { FieldDescriptor, FieldOption } from '../../lib/formSchema';
import { readValue, writeValue } from '../../lib/fieldBinding';
import { filterTreeRetainingAncestors } from '../../lib/treeFilter';
import { FieldControl } from './FieldControl';
import { MenuPosition } from './MenuPosition';

/**
 * Menu Placement — an evolution of TaxonomyCombobox, per the handoff: keep its filter
 * behavior, add ancestor retention and a breadcrumb confirmation.
 *
 * Reuses the same `treeFilter` the menu manager uses, which is why that was built as
 * a shared utility: a parent-item filter that drops parents is the exact bug the menu
 * manager was designed to avoid, and it would be just as wrong here.
 */

interface Props {
  /** The `menu[parent]` select. */
  parent?: FieldDescriptor;
  /** Menu link title, "Provide a menu link", and anything else menu-related. */
  others: FieldDescriptor[];
  /**
   * The node's own Title, used to default the menu link title.
   *
   * Passed in rather than looked up here because it lives in a different section, and
   * because its machine name varies — a site running the Title module calls it
   * title_field. primaryRole recognises both names, whatever the type labels it.
   */
  nodeTitle?: FieldDescriptor;
  errorFor: (field: FieldDescriptor) => string | null;
}

/**
 * Indent per level, in px.
 *
 * Smaller than the menu manager's 26px because the rail is only 451px wide and real
 * menus run deep — the live main menu nests Specialties › Cardiology & Cardiac Surgery ›
 * Our Services › Active BP Monitoring › Video Tutorial, which is five levels before you
 * reach a leaf.
 */
const INDENT_PX = 14;

/** Beyond this, extra levels stop adding indent so labels keep usable width. */
const MAX_VISUAL_DEPTH = 8;

/**
 * Above this many parents, nothing is listed until the editor types.
 *
 * Measured on the live Vagelos form: menu[parent] offers 3,149 options across two menus,
 * nested up to 16 levels. Rendering that many rows is both slow and useless — no one
 * scrolls three thousand items. Searching is the only sane entry point at that size.
 */
const SEARCH_FIRST_THRESHOLD = 150;

/** Never render more than this many rows at once, however broad the query. */
const MAX_RENDERED = 120;

/**
 * How many ancestors to name on a row.
 *
 * The rail is 451px and the live main menu nests 16 deep, so a full trail wraps to three
 * lines and buries the item you are trying to read. The nearest two are what disambiguate
 * — "Our Services" under Cardiology is a different thing from "Our Services" under
 * Radiology — and anything above that is signalled with a leading ellipsis.
 */
const TRAIL_SHOWN = 2;

/** Drupal names a menu's root option `<Main Menu>`; the brackets are markup, not a title. */
const rootLabel = (label: string) => label.replace(/^<(.+)>$/, '$1');

/**
 * One-line state for the rail header: "Not in the menu", "Top level", or the parent.
 *
 * Exported for NodeEditor's panel header, so the header and the section cannot disagree
 * about where the page will appear.
 */
export function menuSummary(parent: FieldDescriptor | undefined, others: FieldDescriptor[]): string {
  const enabled = others.find(f => f.machineName === 'menu[enabled]');
  if (enabled && readValue(enabled) !== true) return 'Not in the menu';
  if (!parent) return '';
  const option = parent.options?.find(o => o.value === String(readValue(parent)));
  if (!option) return '';
  return option.depth === 0 ? 'Top level' : rootLabel(option.label);
}

export const MenuSection = ({ parent, others, nodeTitle, errorFor }: Props) => {
  const [value, setValue] = useState<string>(() => (parent ? String(readValue(parent)) : ''));
  const [query, setQuery] = useState('');
  const [showAdvanced, setShowAdvanced] = useState(false);
  /**
   * The parent picker stays shut behind "Change" until it is wanted.
   *
   * Most saves do not move a page, and a 250px scrolling list of three thousand parents
   * is the tallest thing in the rail; the breadcrumb says where the page lives in one
   * line. A rejected parent opens it, so a validation error is never behind a click.
   */
  const [pickerOpen, setPickerOpen] = useState(() => Boolean(parent && errorFor(parent)));
  // Re-renders the Position list when the link title changes, since it sorts by it.
  const [, setTick] = useState(0);
  const bump = useCallback(() => setTick(t => t + 1), []);

  /** `menu[weight]`, which Position writes for the editor instead of showing a -50…50 select. */
  const weight = useMemo(() => others.find(f => f.machineName === 'menu[weight]'), [others]);

  // Menu-attribute fields: real, but not what anyone opens this section for. The weight
  // is left out: Position is its control, and shows the raw select itself as a fallback.
  const advancedOthers = useMemo(
    () => others.filter(f => f.advanced && f !== weight),
    [others, weight]
  );

  /** The two controls a parent selection writes to, shown right under the picker. */
  const gating = useMemo(
    () => others.filter(f => !f.advanced
      && (f.machineName === 'menu[enabled]' || f.machineName === 'menu[link_title]')),
    [others]
  );
  /** Everything else non-advanced, including any fields a site has added of its own. */
  const otherPlain = useMemo(
    () => others.filter(f => !f.advanced
      && f.machineName !== 'menu[enabled]' && f.machineName !== 'menu[link_title]'
      && f.machineName !== 'menu[weight]'),
    [others]
  );

  /**
   * EVERY option Drupal offers, at any depth.
   *
   * This previously filtered to depth <= 3, which silently removed most of the menu from
   * the picker — only top-level items and their immediate children could be chosen. On
   * the live main menu that excludes almost everything worth selecting.
   *
   * Filtering by depth was the wrong idea at any number: Drupal's `menu[parent]` select
   * already contains exactly the legal parents, having excluded anything that would push
   * the tree past MENU_MAX_DEPTH. Second-guessing that list can only remove valid
   * choices.
   */
  const options = useMemo(() => parent?.options ?? [], [parent]);

  const ancestorsByValue = useMemo(() => {
    /**
     * One pass, not an ancestor walk per row.
     *
     * The select is in tree order, so the running trail indexed by depth IS the ancestry:
     * truncate it to the item's depth, and what remains are its ancestors. Calling
     * ancestorIndices per option instead is O(n²), and at 3,331 options that ran on every
     * keystroke once matching moved to the full path.
     */
    const trail: string[] = [];
    const map = new Map<string, string[]>();
    for (const option of options) {
      trail.length = option.depth;
      map.set(option.value, trail.slice(0, option.depth));
      trail[option.depth] = option.label;
    }
    return map;
  }, [options]);

  /**
   * Match against the whole path, not just the item's own title.
   *
   * Typing "gharavi" used to find only items with "gharavi" in their own name — the
   * Gharavi Lab menu root and one unrelated news item — while every page actually inside
   * that section stayed invisible, because none of them repeat the section's name. There
   * was no way to reach a child of a section you had just found.
   *
   * Menu roots are deliberately included in the path. On this site the thing you search
   * for IS often a root ("Gharavi Lab"), and it is what its descendants have in common.
   */
  const pathText = useCallback(
    (option: FieldOption) =>
      [...(ancestorsByValue.get(option.value) ?? []), option.label].join(' '),
    [ancestorsByValue]
  );

  const trailOf = useCallback((option: FieldOption): { labels: string[]; deeper: boolean } => {
    const chain = ancestorsByValue.get(option.value) ?? [];    // outermost first
    return {
      labels: chain.slice(-TRAIL_SHOWN),                       // nearest few
      deeper: chain.length > TRAIL_SHOWN,
    };
  }, [ancestorsByValue]);

  const filtered = useMemo(
    () => filterTreeRetainingAncestors(options, query, pathText),
    [options, query, pathText]
  );

  const searching = query.trim().length > 0;
  /** With a huge menu, an empty query lists nothing rather than everything. */
  const searchFirst = options.length > SEARCH_FIRST_THRESHOLD && !searching;
  const visible = useMemo(
    () => (searchFirst ? [] : filtered.items.slice(0, MAX_RENDERED)),
    [filtered.items, searchFirst]
  );
  const truncated = !searchFirst && filtered.items.length > visible.length;

  /**
   * Breadcrumb for the current selection: "Will appear under About Us › Annual Report
   * › Dean's Message". Built from the same ancestor walk the filter uses, so the two
   * cannot disagree about who a parent is.
   */
  const breadcrumb = useMemo(() => {
    const selected = options.find(o => o.value === value);
    if (!selected) return null;
    // Same ancestry map the filter and the row trails use, so the three cannot disagree
    // about who a parent is. Gaps dropped: a select that skips a depth level (the List
    // capture does) leaves holes in the trail, and a hole is not an ancestor.
    return [...(ancestorsByValue.get(value) ?? []), selected.label]
      .filter((crumb): crumb is string => typeof crumb === 'string');
  }, [options, value, ancestorsByValue]);

  /** Deepest level present, for the "N levels deep" hint. */
  const maxDepth = useMemo(
    () => options.reduce((deepest, o) => Math.max(deepest, o.depth), 0),
    [options]
  );

  /**
   * Matched on machine name, not label.
   *
   * These come from core's menu module, so `menu[enabled]` and `menu[link_title]` are
   * fixed — unlike a content type's own fields, whose names vary and whose labels are the
   * only stable handle. A label would also break under translation or a theme override.
   * (baseName is no use here: every menu control shares the base name `menu`.)
   */
  const enabled = useMemo(
    () => others.find(f => f.machineName === 'menu[enabled]'), [others]);
  const linkTitle = useMemo(
    () => others.find(f => f.machineName === 'menu[link_title]'), [others]);

  /**
   * Ancestor labels for one option, nearest last, capped at TRAIL_SHOWN.
   *
   * Indentation alone was not enough to tell rows apart: a search shows matches next to
   * dimmed ancestors, and once the list scrolls the parent rows leave the viewport, so a
   * row carrying only its own title gives no way to know which of six "Our Services" it
   * is. Built from the same ancestor walk as the breadcrumb and the filter, so the three
   * cannot disagree about who a parent is.
   */
  const select = (option: FieldOption) => {
    setValue(option.value);
    if (parent) writeValue(parent, option.value);
    setPickerOpen(false);
    setQuery('');
    ensureInMenu();
  };

  const ensureInMenu = () => {

    /**
     * Choosing a parent IS placing the node in the menu, so enable the link.
     *
     * Drupal 7 gates the entire menu fieldset on menu[enabled] — "Provide a menu link",
     * unchecked by default and captioned "Not in menu". With it unchecked,
     * menu_node_save() discards the parent and the title, so a placement chosen here
     * vanished on save with nothing reported. Writing the parent alone was setting a
     * value Drupal had already decided to ignore.
     */
    if (enabled && readValue(enabled) !== true) writeValue(enabled, true);

    /**
     * And a link title, which Drupal requires once the link is enabled.
     *
     * Without this, fixing the checkbox alone would trade silent loss for a validation
     * error on save. The node's own title is what an editor would type, and it stays
     * editable in the field above.
     */
    if (linkTitle && nodeTitle && !String(readValue(linkTitle)).trim()) {
      const title = String(readValue(nodeTitle)).trim();
      if (title) writeValue(linkTitle, title);
    }
  };

  /** This link's title as Drupal will sort it: the link title, else the page's. */
  const selfTitle = (linkTitle && String(readValue(linkTitle)).trim())
    || (nodeTitle && String(readValue(nodeTitle)).trim())
    || 'This page';

  return (
    <div className="flex flex-col gap-3.5">
      {/*
        The design's order: the two controls that decide WHETHER the page is in the menu
        and what the link says, then where it lives, then where among its siblings.

        A site's own non-advanced menu fields come after all of that — Vagelos has two
        ("Menu modal: NID", "Link tooltip") — because ahead of the picker they pushed the
        placement control to fifth in a section called Menu Placement.
      */}
      {gating.map(field => (
        <FieldControl key={field.machineName} field={field} dense error={errorFor(field)} onChange={bump} />
      ))}

      {parent && (
        <>
          <div className="flex flex-col gap-1.5" data-menu-parent>
            <span id="d7-lives-under" className="text-eyebrow font-semibold uppercase text-ink-secondary">
              Lives under
            </span>

            {/*
              The box showing the current parent IS the control that changes it.

              It was drawn like a field but was inert, with a small "Change" link beside
              the label doing the work — reported as "I can't select the parent item".
              Whatever looks like the control has to be the control, so the whole box is
              one button, and "Change" sits inside it next to a dropdown chevron.
            */}
            <button
              type="button"
              onClick={() => { setPickerOpen(v => !v); setQuery(''); }}
              aria-expanded={pickerOpen}
              aria-labelledby="d7-lives-under"
              aria-describedby="d7-lives-under-path"
              data-parent-picker-toggle
              data-menu-crumb
              className="w-full flex items-center gap-2 px-3 py-2 bg-white border border-rule-control rounded text-left text-control text-ink hover:border-cu-blue transition-colors duration-200 ease-studio"
            >
              <span id="d7-lives-under-path" className="flex-1 min-w-0 flex items-center flex-wrap gap-1">
                {(breadcrumb ?? []).map((crumb, i) => (
                  <span key={`${crumb}-${i}`} className="flex items-center gap-1">
                    {i > 0 && <ChevronRight size={11} className="text-ink-muted" aria-hidden />}
                    <span>{rootLabel(crumb)}</span>
                  </span>
                ))}
              </span>
              <span className="shrink-0 flex items-center gap-1 text-help font-semibold text-cu-blue">
                {pickerOpen ? 'Done' : 'Change'}
                {pickerOpen ? <ChevronUp size={13} aria-hidden /> : <ChevronDown size={13} aria-hidden />}
              </span>
            </button>

            {pickerOpen && (
              <div className="flex flex-col gap-1.5">
                <input
                  type="text"
                  value={query}
                  onChange={e => setQuery(e.target.value)}
                  placeholder="Type to find the parent page"
                  aria-label={parent.label}
                  autoFocus
                  className="w-full px-3 py-2 bg-white border border-cu-blue rounded text-control text-ink placeholder:text-ink-placeholder"
                />

              <div className="max-h-[220px] overflow-y-auto border border-rule rounded">
                {searchFirst ? (
                  <p className="px-3 py-3 text-help text-ink-help">
                    Type above to search {options.length.toLocaleString()} possible parents.
                  </p>
                ) : filtered.items.length === 0 ? (
                  <p className="px-3 py-3 text-help text-ink-help">Nothing matches “{query}”.</p>
                ) : (
                  visible.map(option => {
                    const isSelected = option.value === value;
                    // A row present only to preserve hierarchy is dimmed, so it reads as
                    // context rather than a result.
                    const isContext = !filtered.isMatch(option);
                    // Only real results carry a trail. A dimmed context row IS an ancestor,
                    // so restating its own lineage would be noise on the rows that need it least.
                    const trail = isContext ? { labels: [], deeper: false } : trailOf(option);
                    return (
                      <button
                        key={option.value}
                        type="button"
                        onClick={() => select(option)}
                        data-parent-option={option.value}
                        data-selected={isSelected ? '' : undefined}
                        aria-pressed={isSelected}
                        className={`w-full text-left px-2 py-1 text-control flex items-start gap-1.5 transition-colors duration-200 ease-studio ${
                          isSelected
                            // Solid, not a tint. A 6%-opacity wash on one row of a scrolling
                            // list is not a selected state — it was reported as not looking
                            // selected at all.
                            ? 'bg-cu-blue text-white font-semibold'
                            : 'text-ink hover:bg-cu-tint'
                        } ${isContext ? 'opacity-60' : ''}`}
                        style={{ paddingLeft: 8 + Math.min(option.depth, MAX_VISUAL_DEPTH) * INDENT_PX }}
                      >
                        {isSelected && <Check size={13} className="mt-0.5 shrink-0" aria-hidden />}
                        <span className="min-w-0">
                          <span data-parent-label className="block">{option.label}</span>
                          {trail.labels.length > 0 && (
                            /*
                              Wraps rather than clipping. The trail reads outermost-first, so
                              `truncate` cut the NEAREST ancestor — the one that tells six items
                              called "Our Services" apart — and left a dangling separator behind
                              it ("in … › Gharavi Lab ›"). A second line costs a row of height and
                              keeps the part worth reading.
                            */
                            <span
                              data-parent-trail
                              className={`block text-help ${isSelected ? 'text-white/85' : 'text-ink-help'}`}
                            >
                              in {trail.deeper ? '… › ' : ''}{trail.labels.join(' › ')}
                            </span>
                          )}
                        </span>
                      </button>
                    );
                  })
                )}
              </div>

              <p className="text-help text-ink-help">
                {/* Not searching: state the size and depth of the menu, whether or not it is
                    big enough to withhold the list. Searching: report the match count. */}
                {!searching
                  ? `${options.length.toLocaleString()} possible parents, ${maxDepth + 1} levels deep.`
                  : truncated
                    ? `Showing ${visible.length} of ${filtered.items.length} rows for ${filtered.matchCount} match${filtered.matchCount === 1 ? '' : 'es'} — keep typing to narrow.`
                    : `${filtered.matchCount} of ${options.length.toLocaleString()} match. Parents are kept visible for context.`}
              </p>

              </div>
            )}

            {errorFor(parent) && (
              <p className="text-help text-burnt font-semibold">{errorFor(parent)}</p>
            )}
          </div>

          {weight && (
            <MenuPosition
              key={value}
              options={options}
              parentValue={value}
              weight={weight}
              selfTitle={selfTitle}
              onPlaced={() => { ensureInMenu(); bump(); }}
            />
          )}
        </>
      )}

      {otherPlain.map(field => (
        <FieldControl key={field.machineName} field={field} dense error={errorFor(field)} />
      ))}

      {advancedOthers.length > 0 && (
        <div className="flex flex-col gap-3">
          <button
            type="button"
            onClick={() => setShowAdvanced(v => !v)}
            aria-expanded={showAdvanced}
            className="self-start flex items-center gap-1.5 text-help font-semibold text-cu-blue hover:underline"
          >
            {showAdvanced ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
            {showAdvanced
              ? `Hide ${advancedOthers.length} rarely-used fields`
              : `Show ${advancedOthers.length} rarely-used fields`}
          </button>
          {showAdvanced && (
            <div data-advanced-fields="menu" className="flex flex-col gap-3 pl-2 border-l-2 border-rule">
              {advancedOthers.map(field => (
                <FieldControl key={field.machineName} field={field} dense error={errorFor(field)} />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
