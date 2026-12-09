import { describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";

// The panel is one source file with no DOM harness, so its contracts are pinned
// at the source level (same approach as panel-actions / client-input). The pure
// behaviour (grouping, scoping, fit maths) lives in spaces-model.test.ts.
const client = await readFile(new URL("../src/client/index.ts", import.meta.url), "utf8");

function between(from: string, to: string): string {
  const a = client.indexOf(from);
  const b = client.indexOf(to, a + from.length);
  if (a < 0 || b < 0) throw new Error(`markers not found: ${from} .. ${to}`);
  return client.slice(a, b);
}

/** The dictionaries are plain object literals: evaluate them rather than guess keys from text. */
function dictionary(from: string, to: string): Set<string> {
  const literal = between(from, to).replace(/^var \w+ = /, "").trim().replace(/[;\s]+$/, "");
  return new Set(Object.keys(new Function(`"use strict"; return (${literal})`)() as Record<string, unknown>));
}

describe("panel copy", () => {
  const en = dictionary("var watchEn = {", "var watchZh = {");
  const zh = dictionary("var watchZh = {", "var watchDict");

  it("ships every string in both languages", () => {
    expect([...en].filter((k) => !zh.has(k))).toEqual([]);
    expect([...zh].filter((k) => !en.has(k))).toEqual([]);
  });

  /** Every string literal in the first argument of a `wt(...)` call: covers `wt(on ? 'a' : 'b')`, not only `wt('a')`. */
  function lookedUp(): Set<string> {
    const keys = new Set<string>();
    for (const call of client.matchAll(/\bwt\(/g)) {
      let depth = 1;
      let arg = "";
      for (let i = call.index! + call[0].length; i < client.length; i++) {
        const c = client[i]!;
        if (c === "(") depth++;
        else if (c === ")" && --depth === 0) break;
        else if (c === "," && depth === 1) break;
        arg += c;
      }
      for (const literal of arg.matchAll(/'([A-Za-z0-9_]+)'/g)) keys.add(literal[1]!);
    }
    return keys;
  }

  it("defines every key the panel looks up, ternaries included", () => {
    const used = lookedUp();
    expect(used.size).toBeGreaterThan(100); // the scan really saw the markup
    expect([...used].filter((k) => !en.has(k))).toEqual([]);
    expect([...used].filter((k) => !zh.has(k))).toEqual([]);
  });

  it("keeps the hints on the fit, release and verification controls to a short line", () => {
    const values = (from: string, to: string): Record<string, string> => {
      const literal = between(from, to).replace(/^var \w+ = /, "").trim().replace(/[;\s]+$/, "");
      return new Function(`"use strict"; return (${literal})`)() as Record<string, string>;
    };
    const zhText = values("var watchZh = {", "var watchDict");
    const enText = values("var watchEn = {", "var watchZh = {");
    for (const key of ["fitHint", "fitActiveHint", "fitTooSmall", "expandCard", "fitNeedsCdp", "releaseHint", "captchaHint", "captchaElsewhere", "blankHint", "dockExpand"]) {
      expect(zhText[key]!.length, `zh ${key}`).toBeLessThanOrEqual(24);
      expect(enText[key]!.length, `en ${key}`).toBeLessThanOrEqual(80);
    }
  });

  it("gives the fit control one plain name everywhere, and describes what the user sees", () => {
    const values = (from: string, to: string): Record<string, string> => {
      const literal = between(from, to).replace(/^var \w+ = /, "").trim().replace(/[;\s]+$/, "");
      return new Function(`"use strict"; return (${literal})`)() as Record<string, string>;
    };
    const zhText = values("var watchZh = {", "var watchDict");
    const enText = values("var watchEn = {", "var watchZh = {");
    for (const key of ["fitLabel", "expandCard", "fitNeedsCdp", "fitTooSmall"]) {
      expect(zhText[key], `zh ${key}`).toContain("纵向填充");
      expect(enText[key]!.toLowerCase(), `en ${key}`).toContain("fill vertically");
    }
    // the old wording (and its unclear "lay the page out at the panel's width") is gone
    for (const text of [...Object.values(zhText), ...Object.values(enText)]) {
      expect(text).not.toMatch(/铺满|按侧栏宽度排版|Fill panel|Lay the page out/);
    }
    expect(zhText.fitHint).toContain("纵向填满");
    expect(enText.fitHint).toContain("top to bottom");
  });

  it("sees keys that are only ever chosen by a condition", () => {
    const used = lookedUp();
    for (const key of ["dockExpand", "dockRestore", "fitRestore", "fitLabel", "captchaHint", "captchaElsewhere"]) {
      expect(used.has(key), key).toBe(true);
    }
  });
});

describe("panel styles", () => {
  const css = between("var TAB_CSS = `", "\n`");

  it("keeps clear of the settings card's .dsh-ego-card family", () => {
    // `.dsh-ego-card` is the settings card's root (border, fill, hover); a panel
    // class of the same name picked all of that up as a stray outline.
    expect(css).not.toMatch(/\.dsh-ego-card(?![\w-])/);
    expect(css).not.toMatch(/\.dsh-ego-card-/);
  });

  it("styles every class the panel markup uses", () => {
    const markup = client.replace(css, "");
    const used = new Set<string>();
    for (const m of markup.matchAll(/['"`]([^'"`\n]*dsh-ego-[^'"`\n]*)['"`]/g)) {
      for (const token of m[1]!.split(/\s+/)) if (/^dsh-ego-(side|tile|menu|fold|chip|over|fitcta|toast|followchip|frame)/.test(token)) used.add(token);
    }
    expect(used.size).toBeGreaterThan(40); // the scan really saw the markup
    const styled = new Set([...css.matchAll(/\.(dsh-ego-[A-Za-z0-9_-]+)/g)].map((m) => m[1]!));
    // classes that are only ever state flags on an element are fine without a rule of their own
    const missing = [...used].filter((c) => !styled.has(c));
    expect(missing).toEqual([]);
  });

  it("honours reduced motion for the overview and the menu", () => {
    const reduced = css.slice(css.indexOf("prefers-reduced-motion: reduce"));
    expect(reduced).toContain(".dsh-ego-menu");
    expect(reduced).toContain(".dsh-ego-tile");
    expect(reduced).toContain(".dsh-ego-fitcta");
  });
});

describe("page overview", () => {
  it("shows only this conversation's pages and folds the rest", () => {
    expect(client).toContain("scopeGroups(this.groups, this.sessionId, this.defaultSpace, this.sessionScopedSpaces)");
    expect(client).toContain("scopePages(this.scope, this.lastList)");
    expect(client).toContain("dsh-ego-fold");
    // read-only: other conversations' tiles offer neither expand nor close
    expect(client).toMatch(/readOnly/);
  });

  it("latches the conversation from the sidebar seat the panel is shown in", () => {
    expect(client).toMatch(/props\.sidebar && props\.sidebar\.mounted/);
    expect(client).toContain("sessionId: props.sessionId");
    expect(client).toContain("controller.setSessionId(mountedSession.getSnapshot())");
    expect(client).toMatch(/inject: function \(\) \{ return \{ ctx: ctx, sidebar: sidebar \} \}/);
  });

  it("opens new pages in the conversation's own space", () => {
    const open = between("var openNewWindow = function (url) {", "var submitAddress");
    expect(open).toContain("/api/ego/open-window");
    expect(open).toContain("sessionId: controller.sessionId");
  });

  it("makes current-session cards keyboard-accessible and other-session cards read-only", () => {
    expect(client).toContain("h(props.readOnly ? 'div' : 'button'");
    expect(client).toContain(".dsh-ego-tile-main:focus-visible");
    expect(client).toContain("'aria-expanded'");
  });
});

describe("fit to panel", () => {
  it("talks to the host only through the prefix-aware helper", () => {
    expect(client).toContain("var VIEWPORT_ROUTE = '/api/ego/viewport'");
    expect(client).toMatch(/fetchEgo\(VIEWPORT_ROUTE/);
    expect(client).not.toMatch(/fetch\('\/api\/ego\/viewport/);
  });

  it("uses the host display pixel ratio for page emulation", () => {
    expect(client).toMatch(/deviceScaleFactor: window\.devicePixelRatio \|\| 1/);
  });

  it("hands a page its own size back when it stops being watched live", () => {
    expect(client).toContain("fitsToRelease(watching, this.ownFits)");
    // panel hidden / unmounted
    expect(client).toMatch(/if \(!visible\) controller\.releaseFits\(\)/);
    expect(between("LivePreviewController.prototype.dispose = function () {", "this.keyboardProxy.dispose()")).toContain("this.releaseFits()");
  });

  it("resizes with the sidebar through a debounced observer, not a timer loop", () => {
    expect(client).toContain("new ResizeObserver(");
    expect(client).toContain("FIT_DEBOUNCE_MS");
    expect(between("var fitKey = ", "// Short-lived notices")).not.toContain("setInterval");
  });
});

describe("release and headless", () => {
  it("releases the browser through the host with a two-step confirm", () => {
    expect(client).toContain("var RELEASE_ROUTE = '/api/ego/release'");
    expect(client).toMatch(/fetchEgo\(RELEASE_ROUTE/);
    expect(client).toContain("releaseConfirm");
    expect(client).toContain("controller.noteReleased()");
  });

  it("offers the headless switch in the settings card, saved like its siblings", () => {
    expect(client).toContain("id: 'plugin-config-ego-browser-headless'");
    expect(client).toContain("controller.edit('headless', v === 'true')");
    // initial draft + both places a saved config is normalised back into the draft
    expect(client).toMatch(/useMockKeychain: false, headless: false/);
    expect(client.match(/headless: config\.headless === true/g)?.length).toBe(2);
  });
});

describe("tab list", () => {
  const css = between("var TAB_CSS = `", "\n`");
  const header = between("var header = h('div', { className: 'dsh-ego-side-head' }", "// ── The ⋯ menu");
  const tab = between("function EgoTabCard(props)", "function pageStill");
  const liveBar = between("var navBar = h('div'", "var body\n");

  it("has one layout: no switch, no saved preference, no layout class", () => {
    for (const gone of ["dsh-ego-tab-layout", "dsh-ego-layout-toggle", "dsh-ego-stacked", "ICON_STACK", "ICON_COMPACT", "siblingTabs"]) {
      expect(client, gone).not.toContain(gone);
    }
  });

  it("asks for sharper stills in the tab list, but never more than the host serves", async () => {
    const compact = Number(/var THUMB_WIDTH = (\d+)/.exec(client)?.[1]);
    const wide = Number(/var THUMB_WIDTH_STACK = (\d+)/.exec(client)?.[1]);
    const server = await readFile(new URL("../src/cast-server.ts", import.meta.url), "utf8");
    const ceiling = Number(/Math\.min\((\d+), Math\.max\(\d+, Math\.round\(width\)\)\)/.exec(server)?.[1]);
    expect(compact).toBeGreaterThan(0);
    expect(wide).toBeGreaterThan(compact);
    expect(wide).toBeLessThanOrEqual(ceiling);
    // the width is NOT part of the key: toggling between the list and the
    // grid reuses the still at hand (a wide still downscales fine in the
    // small grid) instead of re-requesting every page
    expect(client).toContain("var key = thumbKey(page)");
    expect(client).not.toContain("thumbKey(page) + '\\u0000' + this.thumbWidth");
    // the all-pages grid is small cards, so it never asks for the sharp ones
    expect(client).toContain("var wideThumbs = state.view !== 'grid'");
    expect(client).toContain("controller.setThumbWidth(wideThumbs ? THUMB_WIDTH_STACK : THUMB_WIDTH)");
    expect(client).toContain("'&w=' + job.width");
  });

  it("keeps the ⋯ menu in the top bar's right-hand corner, after every other control", () => {
    const order = ["dsh-ego-side-newtab", "dsh-ego-dockfull", "dsh-ego-side-tabsbtn", "menuBtnRef"].map((marker) => header.indexOf(marker));
    expect(order.every((at) => at >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // the menu itself hangs from the panel's right edge, directly under that button
    expect(css).toMatch(/\.dsh-ego-menu \{\s*position: absolute;[^}]*right: 8px;/);
  });

  it("shows the all-pages view as small cards and the tab list as full-width ones", () => {
    expect(between("function EgoPageOverview(props)", "// ── ").length).toBeGreaterThan(0);
    expect(client).toContain("h(EgoPageOverview, pageCardProps)");
    expect(client).toContain("renderTabCard(pageCardProps, page, index)");
    expect(client).toMatch(/\.dsh-ego-sibling-tabs \.dsh-ego-grid \{ grid-template-columns: minmax\(0, 1fr\)/);
    // the compact card's rules never reach the list, and the list's never reach the grid
    expect(css).not.toMatch(/\.dsh-ego-over [^{]*\.dsh-ego-tile-framed/);
  });

  it("lists the tabs under the page on show with no heading, and names none of them 'other'", () => {
    const section = between("var siblingsSection = ", "var showSiblings");
    expect(section).not.toContain("dsh-ego-fold-label");
    const text = `${between("var watchEn = {", "var watchZh = {")}${between("var watchZh = {", "var watchDict")}`;
    expect(text).not.toMatch(/same space|同一 ?Space|同一空间|其他标签页|Other tabs/i);
  });

  describe("every tab has the full set of controls, the page on show included", () => {
    const controls: Array<[string, RegExp, RegExp]> = [
      ["back", /historyAction\('back'\)/, /onHistory\(page, 'back'\)/],
      ["forward", /historyAction\('forward'\)/, /onHistory\(page, 'forward'\)/],
      ["refresh", /panelNavigate\('', true\)/, /onReload\(page\)/],
      ["address", /dsh-ego-side-address/, /dsh-ego-side-address/],
      ["fit", /ICON_FIT/, /ICON_FIT/],
      ["close", /ICON_CLOSE/, /ICON_CLOSE/],
    ];

    for (const [name, live, card] of controls) {
      it(`${name}: in the page on show's toolbar and in every tab's`, () => {
        expect(liveBar).toMatch(live);
        expect(tab).toMatch(card);
      });
    }

    it("lays the buttons out in the same order in both toolbars", () => {
      const order = (source: string, markers: string[]) => markers.map((m) => source.indexOf(m));
      const sorted = (list: number[]) => [...list].sort((a, b) => a - b);
      const live = order(liveBar, ["ICON_CHEVRON_LEFT", "ICON_CHEVRON_RIGHT", "ICON_REFRESH", "dsh-ego-side-address", "ICON_FIT", "ICON_CLOSE"]);
      const card = order(tab, ["ICON_CHEVRON_LEFT", "ICON_CHEVRON_RIGHT", "ICON_REFRESH", "dsh-ego-side-address", "ICON_FIT", "ICON_CLOSE"]);
      expect(live.every((at) => at >= 0)).toBe(true);
      expect(card.every((at) => at >= 0)).toBe(true);
      expect(live).toEqual(sorted(live));
      expect(card).toEqual(sorted(card));
    });

    it("sends each tab's own controls to that tab's page, not to the one on show", () => {
      const props = between("var pageCardProps = {", "var siblingsSection");
      expect(props).toContain("historyAction(action, page.targetId)");
      expect(props).toContain("panelNavigate('', true, page.targetId)");
      expect(between("var navigateCard = function", "var pageCardProps")).toContain("panelNavigate(url, false, page.targetId)");
      expect(props).toContain("onClose: function (page) { controller.closeTab(page.targetId) }");
      // the panel's own toolbar still acts on the current page
      expect(between("var panelNavigate = function", "var normalizeAddress")).toContain("targetId = currentSpace && currentSpace.targetId");
      expect(between("var historyAction = function", "var openUrlInPanel")).toContain("targetId = currentSpace && currentSpace.targetId");
      expect(liveBar).toContain("controller.closeTab(currentSpace.targetId)");
    });

    it("closes with a button that turns red under the pointer, for the page on show and for every tab", () => {
      expect(client.match(/dsh-ego-side-closebtn/g)!.length).toBeGreaterThanOrEqual(3);
      expect(css).toMatch(/\.dsh-ego-side-closebtn:hover:not\(:disabled\) \{ background: var\(--ego-danger\)/);
    });
  });

  describe("an address field in every tab's toolbar", () => {
    it("is a real input in the bar, with the picture's button after it (an input cannot live inside a button)", () => {
      expect(tab.indexOf("'dsh-ego-frame-bar'")).toBeLessThan(tab.indexOf("'dsh-ego-tile-main dsh-ego-tile-pic'"));
      expect(tab.slice(tab.indexOf("h('input'"), tab.indexOf("'dsh-ego-tile-main dsh-ego-tile-pic'"))).toContain("className: 'dsh-ego-side-address'");
    });

    it("sends a tab's address to that tab's own page, whichever page is on screen", () => {
      const send = between("var navigateCard = function", "var pageCardProps");
      expect(send).toContain("panelNavigate(url, false, page.targetId)");
      // an address that is not one is refused with the notice, not sent
      expect(send).toMatch(/if \(url === ''\) \{ setSizeNotice\(wt\('noUrl'\)\); return '' \}/);
    });

    it("sends on Enter, puts the old address back on Escape or when the field loses focus", () => {
      expect(tab).toContain("if (e.key === 'Enter')");
      expect(tab).toContain("else if (e.key === 'Escape')");
      expect(tab).toContain("onBlur: function () { setTyped(null) }");
      // what was just sent stays on show until the page reports its own change, with a time limit
      expect(tab).toContain("if (page.url !== sent.from) { setSent(null)");
      expect(tab).toMatch(/window\.setTimeout\(function \(\) \{ setSent\(null\) \}, 4000\)/);
      expect(tab).toContain("wt('cardAddress', { name: title })");
    });

    it("only ever sends web addresses or about:blank, adding https:// when the scheme is left out", () => {
      const source = between("var normalizeAddress = function", "var raiseAgentWindow").replace(/^var normalizeAddress = /, "return ");
      const normalize = new Function(source)() as (value: string) => string;
      expect(normalize("example.org/docs")).toBe("https://example.org/docs");
      expect(normalize("  http://a.test/x  ")).toBe("http://a.test/x");
      expect(normalize("about:blank")).toBe("about:blank");
      for (const refused of ["", "   ", "javascript:alert(1)", "file:///etc/passwd", "data:text/html,hi", "chrome://settings", "about:config"]) {
        expect(normalize(refused), refused).toBe("");
      }
    });
  });

  describe("other conversations' pages", () => {
    it("stay small, view-only cards: no address field, no buttons", () => {
      const card = between("function EgoPageCard(props)", "function EgoTabCard");
      expect(card).not.toContain("'input'");
      expect(card).toContain("props.readOnly ? 'div' : 'button'");
      expect(between("function renderPageCard", "function renderTabCard")).not.toContain("onNavigate");
    });
  });
});

describe("page frames", () => {
  const css = between("var TAB_CSS = `", "\n`");
  const tab = between("function EgoTabCard(props)", "function pageStill");

  it("shows every tab as a frame: toolbar and picture inside one border, the name under it", () => {
    expect(tab).toContain("'dsh-ego-tile dsh-ego-tile-framed'");
    expect(tab).toMatch(/h\('div', \{ className: 'dsh-ego-frame' \},\s+h\('div', \{ className: 'dsh-ego-frame-bar' \}/);
    expect(tab.indexOf("'dsh-ego-tile-caption'")).toBeGreaterThan(tab.indexOf("'dsh-ego-tile-main dsh-ego-tile-pic'"));
    // clicking the picture or the name shows the tab live
    expect(tab).toContain("'aria-label': wt('cardOpen', { name: title }), onClick: open");
    expect(tab).toContain("className: 'dsh-ego-tile-caption', onClick: open");
  });

  it("puts the page on show in a frame like the tabs', with its toolbar in the bar and its name under it", () => {
    expect(client).toContain("className: navOutside ? 'dsh-ego-side-nav' : 'dsh-ego-side-nav dsh-ego-frame-bar'");
    const live = between("var liveFramed = ", "body = h('div', { className: 'dsh-ego-side-liveview' }");
    expect(live).toContain("'dsh-ego-side-livecard dsh-ego-frame'");
    expect(live).toContain("navOutside ? null : navBar, liveImg");
    expect(client).toContain("className: 'dsh-ego-tile-caption dsh-ego-side-livecap'");
    // the toolbar is drawn once: in the frame, or above the stage, never both
    expect(client).toContain("navOutside ? navBar : null,");
  });

  it("keeps the toolbar and the name up in the top bar where there is no frame to hold them", () => {
    // no page, the video backend (no frame), or a page laid out at the panel's size (it fills the stage)
    expect(client).toContain("var navOutside = !currentSpace || state.backend === 'ffmpeg' || fitOn || fitted");
    expect(client).toContain("var titleText = overviewShown || (currentSpace && !navOutside) ? wt('pagesTitle') : currentSpace ? liveTitle : wt('title')");
  });

  it("lets the picture keep the page's aspect ratio inside the frame", () => {
    // the frame's width leaves room for the toolbar and the name under the stage's height limit
    expect(css).toMatch(/\.dsh-ego-side-livecard \{[^}]*--ego-bar-h: 0px;[^}]*100cqh - 2 \* var\(--ego-pad\) - var\(--ego-bar-h\)/s);
    expect(css).toMatch(/\.dsh-ego-side-livecard\.withbar \{ --ego-bar-h: \d+px; \}/);
    expect(css).toMatch(/\.dsh-ego-side-stage:has\(\.dsh-ego-sibling-tabs\) \.dsh-ego-side-livecard \{[^}]*72cqh - 2 \* var\(--ego-pad\) - var\(--ego-bar-h\)/s);
    // the picture box is what carries the ratio; the pointer handlers stay on its image
    expect(css).toMatch(/\.dsh-ego-side-livebox \{[^}]*aspect-ratio: var\(--ego-ar, 1\.6\)/s);
  });

  it("lines the frames up: the tab list uses the page on show's own side margin", () => {
    expect(css).toMatch(/\.dsh-ego-sibling-tabs \{[^}]*padding: 20px var\(--ego-pad\) 16px/);
  });

  it("keeps the window-edge handles on the stage's visible edges while the tab list scrolls under them", () => {
    // sticky has to come first in the stage to pin at its top
    const stage = between("className: 'dsh-ego-side-stage' + (fitted", "liveFramed,");
    expect(stage).toContain("className: 'dsh-ego-side-resizes'");
    expect(stage.indexOf("dsh-ego-side-resize-right")).toBeGreaterThan(stage.indexOf("dsh-ego-side-resizes"));
    expect(css).toMatch(/\.dsh-ego-side-resizes \{[^}]*position: sticky;[^}]*top: 0;[^}]*height: 0;/);
    // sized from the stage's own height, not from the scrolled content
    expect(css).toMatch(/\.dsh-ego-side-resize-right \{[^}]*height: 100cqh;/);
    expect(css).toMatch(/\.dsh-ego-side-resize-bottom \{[^}]*top: calc\(100cqh - 10px\);/);
    expect(css).toMatch(/\.dsh-ego-side-resize-corner \{[^}]*top: calc\(100cqh - 18px\);/);
  });

  describe("one stretch icon, not two", () => {
    const iconBody = (name: string) => new RegExp(`const ${name} = \`([^\`]+)\``).exec(client)?.[1] ?? "";

    it("draws fill-vertically as two edge bars with an up/down arrow between, not a sidebar glyph and not the host's diagonal arrows", () => {
      const fit = iconBody("ICON_FIT");
      const dock = iconBody("ICON_DOCK_EXPAND");
      expect(fit).not.toBe("");
      expect(fit).not.toBe(dock);
      // a rectangle with a divider reads as the editors' "toggle sidebar" button, which is what it used to be
      expect(fit).not.toContain("<rect");
      // two horizontal bars (top and bottom edge), a vertical stem, and an arrow head at each end of it
      expect(fit.match(/<path d="M5 (?:3\.5|20\.5)h14"\/>/g)).toHaveLength(2);
      expect(fit).toContain('<path d="M12 7.5v9"/>');
      expect(fit).toContain('<path d="M9 10l3-3 3 3"/>');
      expect(fit).toContain('<path d="M9 14l3 3 3-3"/>');
      // the host's fullscreen button keeps its diagonal arrows
      expect(dock).toMatch(/M20 4l-7 7/);
    });

    it("uses the fit icon for the fit controls, and the arrows for the host's fullscreen alone", () => {
      expect(client).toContain("}, icon(ICON_FIT)),");
      const header = between("var header = h('div', { className: 'dsh-ego-side-head' }", "// ── The ⋯ menu");
      expect(header).toContain("ICON_DOCK_EXPAND");
      expect(header).not.toContain("ICON_FIT");
      expect(between("function EgoPageCard(props)", "function pageStill")).not.toContain("ICON_DOCK_EXPAND");
    });

    it("keeps the fit button a toolbar button that only shows when it is on", () => {
      expect(client).toContain("className: 'dsh-ego-side-navbtn dsh-ego-side-fitbtn' + (fitOn ? ' on' : '')");
      expect(css).toMatch(/\.dsh-ego-side-fitbtn\.on \{ background: var\(--ego-accent-tint\)/);
    });
  });
});

describe("host fullscreen", () => {
  const block = between("var hostPanel = props.sidebar", "var noteFitResult");

  it("drives the host's own fullscreen through the pane the button belongs to", () => {
    expect(block).toContain("hostPanel.focusedTarget(e.currentTarget)");
    expect(block).toContain("hostPanel.toggleFullscreen(target)");
  });

  it("only acts for this conversation, on a docked pane, and only when the host offers it", () => {
    expect(block).toContain("typeof hostPanel.focusedTarget === 'function'");
    expect(block).toContain("typeof hostPanel.toggleFullscreen === 'function'");
    expect(block).toContain("props.floating === false");
    expect(block).toContain("target.host !== 'dock'");
    expect(block).toContain("target.sessionId !== controller.sessionId");
  });

  it("learns the host's display mode from the tab's own info, not from guesses", () => {
    const body = between("function EgoNativeWatchBody(props) {", "function EgoWatchIcon");
    expect(body).toContain("info.sidebar.fullscreen");
    expect(body).toContain("info.panel.isFloating");
  });

  it("is a different control from the browser window's own pop-out and maximize", () => {
    expect(client).toContain("wt('raiseWindow')");
    expect(client).toContain("wt('maximizeWindow')");
    expect(client).toContain("wt(props.dockFullscreen ? 'dockRestore' : 'dockExpand')");
  });
});

describe("new and blank tabs", () => {
  it("keeps the panel on a page the list has not caught up with yet", () => {
    const open = between("// open-window returns the target before the next spaces event lists it", "this.currentActiveId = currentTargetId");
    expect(open).toContain("provisional: true");
    expect(open).toContain("this.selectedTabId");
  });

  it("holds the page's place with a box when there is no picture, instead of emptying the panel", () => {
    expect(client).toContain("var blankPage = function (mode, ratio)");
    expect(client).toMatch(/blankPage\(currentSpace\.provisional \? 'opening' : isBlankPage\(currentSpace\.url\) \? 'new' : 'quiet', frameRatio\)/);
    // the old one-line text is gone
    expect(client).not.toContain("className: 'dsh-ego-side-liveurl'");
  });

  it("lets the lists around the picture scroll instead of forwarding the wheel to the page", () => {
    const wheel = between("// Native wheel listener on the STAGE", "// The grid has no live stage");
    expect(wheel).toContain(".dsh-ego-sibling-tabs");
    expect(wheel).toContain("controller.handleWheel(e)");
  });
});

describe("human verification", () => {
  const guides = between("var guides = []", "var pageCardProps");

  it("shows the notice only for the page that needs it, never from a stale flag", () => {
    expect(guides).toContain("humanCheck && page.humanCheck.detected");
    expect(guides).toContain("page.targetId === state.currentTargetId");
  });

  it("tells you to do it in the live page, with the real window as the fallback", () => {
    expect(guides).toContain("here: true");
    const guide = between("function EgoCaptchaGuide(props) {", "// ── startWatchProbe");
    expect(guide).toContain("'captchaHint'");
    expect(guide).toContain("'captchaPopout'");
  });

  it("points at the waiting tab when it is not the one on screen", () => {
    expect(guides).toContain("here: false");
    expect(guides).toContain("controller.openPage(checkAway.targetId, null)");
  });
});
