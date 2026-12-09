import { describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";

// Source-level pins for the still-thumbnail machinery and the panel's
// refresh/action failure paths (M3, M4 and the small fixes reviewed with
// them). The decision logic itself is unit-tested in spaces-model.test.ts
// (stillBudget / stillNeedsFetch); here the panel must be shown to WIRE it.
const client = await readFile(new URL("../src/client/index.ts", import.meta.url), "utf8");

function between(from: string, to: string): string {
  const a = client.indexOf(from);
  const b = client.indexOf(to, a + from.length);
  if (a < 0 || b < 0) throw new Error(`markers not found: ${from} .. ${to}`);
  return client.slice(a, b);
}

const ensureThumbs = between("LivePreviewController.prototype._ensureThumbs = function () {", "LivePreviewController.prototype.setThumbWidth = function (width) {");
const fetchThumb = between("LivePreviewController.prototype._fetchThumb = function (job) {", "LivePreviewController.prototype._rebuildThumbsObj = function () {");
const pruneThumbs = between("LivePreviewController.prototype._pruneThumbs = function () {", "LivePreviewController.prototype._disposeThumbs = function () {");
const disposeThumbs = between("LivePreviewController.prototype._disposeThumbs = function () {", "LivePreviewController.prototype.dismissGuide = function (which) {");

describe("panel stills (M3): eviction frees memory, not knowledge", () => {
  it("tracks fetched keys apart from the bitmap budget", () => {
    expect(client).toContain("this.thumbDone = new Map()");
    expect(client).toContain("this.thumbDead = new Set()");
    expect(fetchThumb).toContain("self.thumbDone.set(job.targetId, job.key)");
    expect(disposeThumbs).toContain("this.thumbDone.clear()");
    expect(disposeThumbs).toContain("this.thumbDead.clear()");
  });

  it("consults stillNeedsFetch before queueing a request, with the fetched key from thumbDone", () => {
    expect(ensureThumbs).toContain("stillNeedsFetch({");
    expect(ensureThumbs).toContain("fetchedKey: this.thumbDone.get(page.targetId)");
    expect(ensureThumbs).toContain("pendingKey: this.thumbPending.get(page.targetId)");
    expect(ensureThumbs).toContain("failed: this.thumbFailed.get(page.targetId)");
  });

  it("sizes the eviction budget from the live page count, so a live page is never evicted", () => {
    expect(fetchThumb).toContain("var budget = stillBudget(self.lastList.length, THUMB_MAX)");
    expect(fetchThumb).toContain("while (self.thumbs.size > budget)");
    expect(fetchThumb).not.toContain("while (self.thumbs.size > THUMB_MAX)");
  });

  it("prunes the fetch knowledge together with the pages", () => {
    expect(pruneThumbs).toContain("this.thumbDone.forEach");
    expect(pruneThumbs).toContain("this.thumbDead.forEach");
  });
});

describe("panel stills: the width is not part of the cache key", () => {
  it("keys on the page change only, so toggling the view reuses the still at hand", () => {
    expect(ensureThumbs).toContain("var key = thumbKey(page)");
    expect(ensureThumbs).not.toContain("var key = thumbKey(page) + '\\u0000' + this.thumbWidth");
  });
});

describe("panel stills: a 404ing thumb route is given up, not retried forever", () => {
  it("marks the target dead on 404 and hints once to restart DSH", () => {
    expect(fetchThumb).toContain("err.status = res.status");
    expect(fetchThumb).toContain("err.status === 404");
    expect(fetchThumb).toContain("self.thumbDead.add(job.targetId)");
    expect(fetchThumb).toContain("self._notice(wt('sizeApiOutdated'))");
    expect(fetchThumb).toContain("if (!self._thumb404Notified) { self._thumb404Notified = true;");
  });

  it("skips dead targets in _ensureThumbs", () => {
    expect(ensureThumbs).toContain("if (this.thumbDead.has(page.targetId)) continue");
  });
});

describe("panel refresh (M4): a failed refresh clears the dead list", () => {
  const refresh = between("LivePreviewController.prototype.refresh = function () {", "LivePreviewController.prototype._renderEmpty = function (reason) {");
  const empty = between("LivePreviewController.prototype._renderEmpty = function (reason) {", "LivePreviewController.prototype._showGhost = function (payload) {");

  it("reads the failure body and clears the list on !res.ok OR ok !== true", () => {
    expect(refresh).toContain("try { data = await res.json() } catch (e) {}");
    expect(refresh).toMatch(/if \(!res\.ok \|\| !data \|\| data\.ok !== true\) \{ self\._renderEmpty\(data && data\.reason\); return \}/);
  });

  it("drops the stale pages unconditionally and keeps the host reason", () => {
    expect(empty).not.toContain("if (this.lastList.length === 0)");
    expect(empty).toContain("this.emptyReason = typeof reason === 'string' && reason ? reason : ''");
    expect(empty).toContain("this._processSpaces([])");
  });

  it("surfaces the reason in the existing empty-state hint, and clears it when pages land", () => {
    expect(client).toContain("state.emptyReason ? state.emptyReason : wt('noActiveHint')");
    expect(client).toContain("s.emptyReason = self.emptyReason");
    expect(client).toContain("emptyReason: ''");
    expect(client).toContain("if (this.liveCount > 0) this.emptyReason = ''");
  });
});

describe("panel closeTab: failures are reported, selection clears only on a confirmed close", () => {
  const close = between("LivePreviewController.prototype.closeTab = function (targetId) {", "LivePreviewController.prototype.toggleHistory = function () {");

  it("parses the response and notices a failed close through the panel notice channel", () => {
    expect(close).toContain("parsed.ok !== true");
    expect(close).toContain("self._notice((parsed && parsed.error) || wt('actionFailed'))");
    expect(close).toContain("return { ok: true }");
    // the failure notice comes before the reset; the reset sits after the
    // confirmed-close return point, so it cannot run on a failed close
    const resetAt = close.indexOf("if (self.selectedTabId === targetId)");
    const failAt = close.indexOf("self._notice(");
    expect(failAt).toBeGreaterThan(-1);
    expect(resetAt).toBeGreaterThan(failAt);
  });

  it("hands the controller the panel's notice setter for the life of the mount", () => {
    expect(client).toContain("controller.noticeSink = setSizeNotice");
    expect(client).toContain("if (controller.noticeSink === setSizeNotice) controller.noticeSink = null");
    expect(client).toContain("LivePreviewController.prototype._notice = function (text) {");
  });
});

describe("panel login-import poller: the click-started loop dies with the panel", () => {
  it("stores the timer and liveness flag in a ref and clears them on unmount", () => {
    expect(client).toContain("var importPollRef = React.useRef(null)");
    expect(client).toContain("poll.active = false; if (poll.timer !== null) window.clearTimeout(poll.timer); importPollRef.current = null");
    expect(client).toContain("if (importPollRef.current !== poll || !poll.active) return");
  });

  it("no longer schedules raw timeouts that nothing can cancel", () => {
    expect(client).not.toContain("window.setTimeout(tick, 800)");
    expect(client).not.toContain("window.setTimeout(tick, 1200)");
    expect(client).not.toContain("window.setTimeout(tick, 500)");
    expect(client).toContain("scheduleTick(500)");
    expect(client).toContain("scheduleTick(800)");
    expect(client).toContain("scheduleTick(1200)");
  });
});

describe("panel dead code", () => {
  it("no longer declares the unused escapeHtml helper or the never-assigned watchRenewTimer", () => {
    expect(client).not.toContain("escapeHtml");
    expect(client).not.toContain("watchRenewTimer");
  });
});
