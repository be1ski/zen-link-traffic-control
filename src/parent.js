"use strict";
/* global ExtensionAPI, ChromeUtils, Services, Ci */

// Little Zen remembers a container per site, the way Little Arc remembers a profile per site.

const LOG_PREFIX = "zen-link-traffic-control:";

/** The memory: a JSON object { "<site>": <userContextId> }. */
const PREF = "extensions.zen-link-traffic-control.sites";

/** Restores of everything the add-on changed, run when it is disabled or removed. */
const cleanups = new Set();

let ZenLittleWindow;
let ZenWindowSync;

/**
 * Replaces object[name] with the own property build(original), where original is the function
 * object[name] held, own or inherited. The returned restore acts only while object[name] is still
 * that wrapper: it puts back an own original, or deletes the own property to uncover an inherited one.
 */
function override(object, name, build) {
  const original = object[name];
  const wasOwn = Object.hasOwn(object, name);
  const wrapper = build(original);
  object[name] = wrapper;
  return () => {
    if (object[name] !== wrapper) {
      return;
    }
    if (wasOwn) {
      object[name] = original;
    } else {
      delete object[name];
    }
  };
}

function siteOf(spec) {
  try {
    const uri = Services.io.newURI(spec);
    return uri.schemeIs("http") || uri.schemeIs("https") ? uri.host.toLowerCase().replace(/^www\./, "") : null;
  } catch {
    return null;
  }
}

/** The site as the address bar shows it: an IDN one in Unicode, unless Gecko shows it as punycode against spoofing. */
function displayName(site) {
  try {
    const uri = Services.io.newURI(`http://${site}`);
    return uri.asciiHost === site ? uri.displayHost : site;
  } catch {
    return site;
  }
}

function readMemory() {
  let value;
  try {
    value = JSON.parse(Services.prefs.getStringPref(PREF, "{}"));
  } catch {
    return new Map();
  }
  if (!value || typeof value != "object" || Array.isArray(value)) {
    return new Map();
  }
  return new Map(Object.entries(value).filter(([, id]) => Number.isInteger(id) && id >= 0));
}

/** Stores the site's container, keeping the valid entries of the memory and dropping the rest. */
function remember(site, userContextId) {
  const memory = readMemory();
  memory.set(site, userContextId);
  Services.prefs.setStringPref(PREF, JSON.stringify(Object.fromEntries(memory)));
}

/**
 * The window's link from the opening arguments ZenLittleWindow.open gave it: the URL ("about:blank" for a window
 * opened without one) and whether the window is address-bar-only; null when they are missing or unreadable.
 */
function windowLink(win) {
  try {
    const [url, options] = win.arguments ?? [];
    if (typeof url != "string" || !(options instanceof Ci.nsIPropertyBag2)) {
      return null;
    }
    return { url, urlbarOnly: options.hasKey("zen-little-window-urlbar-only") };
  } catch (e) {
    console.error(LOG_PREFIX, e);
    return null;
  }
}

function pickSite(win) {
  const link = windowLink(win);
  if (!link) {
    return null;
  }
  return siteOf(link.urlbarOnly ? win.gBrowser.selectedBrowser.currentURI.spec : link.url);
}

function uses(space, userContextId) {
  return (space.containerTabId || 0) === userContextId;
}

/** The container of the window's selected tab, or the window's own for Zen's empty tab, as Zen's pill reads it. */
function currentContainer(win) {
  const tab = win.gBrowser.selectedTab;
  return !tab || tab.hasAttribute("zen-empty-tab") ? win.gZenLittleWindow.userContextId : tab.userContextId ?? 0;
}

/**
 * Zen's spaces and the active one as the regular window Zen moves pages into has them. Zen's saved spaces keep a
 * space's old container until the session is saved, so they are read only while no such window has spaces.
 */
function currentSpaces() {
  const workspaces = ZenWindowSync?.firstSyncedWindow?.gZenWorkspaces;
  const spaces = workspaces?.getWorkspaces() ?? [];
  if (!spaces.length) {
    return ZenLittleWindow.getSpaces();
  }
  return { active: spaces.find(space => space.uuid === workspaces.activeWorkspace) ?? spaces[0], spaces };
}

function targetSpace(win) {
  const { active, spaces } = currentSpaces();
  const container = currentContainer(win);
  if (!active || uses(active, container)) {
    return active;
  }
  return spaces.find(space => uses(space, container)) ?? active;
}

const graphemes = new Intl.Segmenter();

/** A space's name as Zen's button shows it: at most 12 graphemes as is, else the first 6, "…", the last 5. */
function shortenSpaceName(name) {
  let units;
  try {
    units = [...graphemes.segment(name)].map(part => part.segment);
  } catch {
    units = Array.from(name);
  }
  return units.length <= 12 ? name : units.slice(0, 6).join("") + "\u2026" + units.slice(-5).join("");
}

/** Writes "Open in <space>" on the window's button as Zen does, or Zen's "Open in new window" for no space. */
function setLabel(win, space) {
  const label = win.document.getElementById("zen-little-window-open-label");
  label.title = space?.name ?? "";
  if (space) {
    win.document.l10n.setAttributes(label, "zen-little-window-open-in-space", {
      space: shortenSpaceName(space.name),
    });
  } else {
    win.document.l10n.setAttributes(label, "zen-little-window-open-in-new-window");
  }
}

/**
 * Puts Zen's own label back: the active space, with its full name as title. When the label shows another space,
 * Fluent would retranslate it later and drop the title, so the arguments are set while Fluent does not observe and the
 * shown name is replaced in place, keeping whatever Fluent put around it.
 */
function restoreZenLabel(win) {
  const doc = win.document;
  const label = doc.getElementById("zen-little-window-open-label");
  const { active } = ZenLittleWindow.getSpaces();
  const { id, args } = doc.l10n.getAttributes(label);
  const shown = label.querySelector('[data-l10n-name="space"]');
  const name = active && shortenSpaceName(active.name);
  const stale = id === "zen-little-window-open-in-space" && typeof args?.space == "string" && args.space !== name;
  if (!active || !shown || !stale) {
    setLabel(win, active);
    return;
  }
  doc.l10n.pauseObserving();
  try {
    setLabel(win, active);
    shown.textContent = shown.textContent.replace(args.space, () => name);
  } finally {
    doc.l10n.resumeObserving();
  }
}

/**
 * The principal to load a page with in another container, as Zen's pill makes it (TabContextMenu.reopenInContainer):
 * a null one for none, the content principal with the container's attributes, any other (system) unchanged.
 */
function containerPrincipal(principal, userContextId) {
  if (!principal || principal.isNullPrincipal) {
    return Services.scriptSecurityManager.createNullPrincipal({ userContextId });
  }
  if (principal.isContentPrincipal) {
    return Services.scriptSecurityManager.principalWithOA(principal, { userContextId });
  }
  return principal;
}

/**
 * Where a move goes and whether the selected tab is first reopened in the destination's container. The
 * destination comes from the regular window Zen moves pages into when there is one, else from Zen's saved spaces.
 */
function planMove(win, aSpaceId, linkTab) {
  const spaceId = aSpaceId ?? targetSpace(win)?.uuid ?? null;
  const stock = { spaceId, reopen: null };
  if (!spaceId) {
    return stock;
  }
  const synced = ZenWindowSync.firstSyncedWindow;
  const destination = synced
    ? synced.gZenWorkspaces.getWorkspaceFromId(spaceId)
    : ZenLittleWindow.getSpaces().spaces.find(space => space.uuid === spaceId);
  if (!destination) {
    return stock;
  }
  const tab = win.gBrowser.selectedTab;
  if (
    tab.closing ||
    tab.hasAttribute("zen-empty-tab") ||
    tab.hasAttribute("zen-glance-tab") ||
    uses(destination, tab.userContextId ?? 0)
  ) {
    return stock;
  }
  const browser = tab.linkedBrowser;
  const spec = browser.currentURI.spec;
  let url = spec;
  let principal = browser.contentPrincipal;
  if (spec === "about:blank") {
    // Nothing committed yet: only the tab the window loaded its link in is reopened, at that link.
    const link = windowLink(win);
    if (tab !== linkTab || !link || !(win.arguments[8] instanceof Ci.nsIPrincipal)) {
      return stock;
    }
    url = link.url;
    principal = win.arguments[8];
  }
  if (siteOf(url) === null) {
    // Only a web page is reopened: Gecko refuses some others with the new principal (data:, view-source:), and a link
    // that went to an application would go to it again.
    return stock;
  }
  const userContextId = destination.containerTabId || 0;
  return {
    spaceId,
    reopen: {
      tab,
      spec,
      innerWindowID: browser.innerWindowID,
      url,
      principal: containerPrincipal(principal, userContextId),
      userContextId,
    },
  };
}

/**
 * Reopens the tab in the plan's container next to it, selected and muted as it was, and closes the original. Never
 * throws; judged by its outcome: true once the reopened tab is the only copy, else every tab the attempt opened
 * is closed, the original is selected again, the reason is logged, and false; null when a tab it opened stays open,
 * which Zen's move would take along.
 */
function reopenTab(win, { tab, url, principal, userContextId }) {
  const { gBrowser } = win;
  const removal = { animate: false, skipPermitUnload: true };
  const opened = [];
  let collect = null;
  try {
    const attempt = Services.uuid.generateUUID().toString();
    collect = event => {
      if (event.detail?.zenLinkTrafficControl === attempt) {
        opened.push(event.target);
      }
    };
    gBrowser.tabContainer.addEventListener("TabOpen", collect);
    gBrowser.addTab(url, {
      userContextId,
      tabIndex: tab.index + 1,
      triggeringPrincipal: principal,
      eventDetail: { zenLinkTrafficControl: attempt },
    });
  } catch (e) {
    console.error(LOG_PREFIX, e);
  } finally {
    try {
      gBrowser.tabContainer.removeEventListener("TabOpen", collect);
    } catch (e) {
      console.error(LOG_PREFIX, e);
    }
  }

  let reason;
  const [newTab] = opened;
  if (opened.length !== 1) {
    reason = `it opened ${opened.length} tabs`;
  } else if ((newTab.userContextId ?? 0) !== userContextId) {
    reason = "its tab is in another container";
  } else {
    let selected = false;
    try {
      gBrowser.selectedTab = newTab;
      selected = gBrowser.selectedTab === newTab;
    } catch (e) {
      // A selection that throws counts as refused, even when the tab got selected.
      console.error(LOG_PREFIX, e);
    }
    if (!selected) {
      reason = "its tab could not be selected";
    } else {
      try {
        if (tab.muted && !newTab.muted) {
          newTab.toggleMuteAudio(tab.muteReason);
        }
        gBrowser.removeTab(tab, removal);
      } catch (e) {
        console.error(LOG_PREFIX, e);
      }
      if (tab.closing || !tab.isConnected) {
        return true;
      }
      reason = "the original tab was not closed";
    }
  }
  for (const leftover of opened) {
    try {
      if (leftover.isConnected) {
        gBrowser.removeTab(leftover, removal);
      }
    } catch (e) {
      console.error(LOG_PREFIX, e);
    }
  }
  try {
    gBrowser.selectedTab = tab;
  } catch (e) {
    console.error(LOG_PREFIX, e);
  }
  if (opened.some(leftover => leftover.isConnected && !leftover.closing)) {
    console.error(LOG_PREFIX, `reopen failed, ${reason}, and a tab it opened is still open; not moving`);
    return null;
  }
  console.error(LOG_PREFIX, `reopen failed, ${reason}; moving the original as is`);
  return false;
}

/**
 * gZenLittleWindow.openInSpace in a patched window: the move planMove plans, ending in exactly one stock move. Returns
 * null with no move at all while another move of the window is pending, when the page asks to stay, when the add-on
 * was disabled or the page changed (or could not be read) during its leave-page check, or when a failed reopen left
 * a tab it opened.
 */
async function moveToSpace(win, aSpaceId, state, original) {
  if (state.moving) {
    return null;
  }
  state.moving = true;
  try {
    let spaceId = aSpaceId;
    let reopen = null;
    try {
      const plan = planMove(win, aSpaceId, state.linkTab);
      spaceId = plan.spaceId;
      if (plan.reopen) {
        // The page's own leave-page check, as Firefox runs it before closing a tab.
        if ((await win.gBrowser.runBeforeUnloadForTabs([plan.reopen.tab])) === true || state.disposed) {
          return null;
        }
        let again = null;
        try {
          again = win.closed ? null : planMove(win, aSpaceId, state.linkTab);
        } catch (e) {
          console.error(LOG_PREFIX, e);
        }
        if (
          again?.spaceId !== spaceId ||
          !again.reopen ||
          ["tab", "spec", "innerWindowID", "userContextId"].some(key => again.reopen[key] !== plan.reopen[key])
        ) {
          console.error(LOG_PREFIX, "page changed during the leave-page check, or could not be checked again");
          return null;
        }
        reopen = plan.reopen;
      }
    } catch (e) {
      console.error(LOG_PREFIX, e);
    }
    if (reopen && reopenTab(win, reopen) === null) {
      return null;
    }
    // The flag stays set until the stock move has settled, so a call meanwhile cannot start a second move.
    return await original.call(win.gZenLittleWindow, spaceId);
  } finally {
    state.moving = false;
  }
}

/**
 * Installs the window unit in a little window: the button names, and the caret menu marks, the target space; a
 * container pick is remembered for the window's site; a move takes the page to the target space, or the picked one,
 * in that space's container. fromStartupObserver is true when the window has just finished starting, false for one
 * that was already open when the add-on started. Skip windows that lack the required Zen controls.
 */
function patchWindow(win, fromStartupObserver) {
  const { document: doc, gBrowser } = win;
  const spacesPopup = doc.getElementById("zen-little-window-spaces-popup");
  const containerPopup = doc.getElementById("zen-little-window-container-popup");
  if (
    typeof win.gZenLittleWindow?.openInSpace != "function" ||
    !doc.getElementById("zen-little-window-open-label") ||
    !spacesPopup ||
    !containerPopup
  ) {
    return;
  }
  // linkTab: the tab the window loads its link in until that tab commits a page; unknown (null) for a window that
  // was open before the add-on started, and none once the tab has left its initial document before the unit starts
  // (an about:blank it went to later is no longer the initial one). moving: a move of the window is pending.
  const initial = gBrowser.selectedBrowser.browsingContext?.currentWindowGlobal?.isInitialDocument === true;
  const linkTab = fromStartupObserver && initial ? gBrowser.selectedTab : null;
  const state = { disposed: false, linkTab, moving: false };
  let restoreMove = null;
  let pendingTitle = null;

  const update = () => {
    if (state.disposed) {
      return;
    }
    try {
      const target = targetSpace(win);
      setLabel(win, target);
      if (target && doc.hasPendingL10nMutations) {
        // Fluent drops the title when it applies new arguments (Zen's message has none): set the full name again once
        // it has, unless the add-on was disabled or Zen has set other arguments meanwhile. A later update of ours
        // replaces the pending listener.
        const label = doc.getElementById("zen-little-window-open-label");
        const args = label.getAttribute("data-l10n-args");
        doc.removeEventListener("L10nMutationsFinished", pendingTitle);
        pendingTitle = () => {
          pendingTitle = null;
          if (!state.disposed && label.getAttribute("data-l10n-args") === args) {
            label.title = target.name;
          }
        };
        doc.addEventListener("L10nMutationsFinished", pendingTitle, { once: true });
      }
      for (const item of spacesPopup.children) {
        if (target && item.getAttribute("zen-workspace-id") === target.uuid) {
          item.setAttribute("type", "radio");
          item.setAttribute("checked", "true");
        } else {
          item.removeAttribute("type");
          item.removeAttribute("checked");
        }
      }
    } catch (e) {
      console.error(LOG_PREFIX, e);
    }
  };
  const progress = {
    onLocationChange(browser, webProgress, request, location) {
      if (!webProgress.isTopLevel) {
        return;
      }
      if (browser === state.linkTab?.linkedBrowser && location.spec !== "about:blank") {
        state.linkTab = null;
      }
      if (browser === gBrowser.selectedBrowser) {
        update();
      }
    },
  };
  const recordPick = event => {
    try {
      const id = event.target.getAttribute("data-usercontextid");
      if (/^\d+$/.test(id)) {
        const site = pickSite(win);
        if (site !== null) {
          remember(site, Number(id));
        }
      }
    } catch (e) {
      console.error(LOG_PREFIX, e);
    }
  };
  // Zen added its own listeners on the window and on both menus first, so update runs after them: after Zen's own
  // label update on activate, after Zen's container change, after Zen refills the caret menu. recordPick captures,
  // so it runs before Zen's container change replaces the tab, while the tab still shows the picked-for page.
  const listeners = [
    [win, "activate", update],
    [gBrowser.tabContainer, "TabSelect", update],
    [containerPopup, "command", update],
    [spacesPopup, "popupshowing", update],
    [containerPopup, "command", recordPick, true],
  ];

  const dispose = restoreLabel => {
    if (state.disposed) {
      return;
    }
    state.disposed = true;
    cleanups.delete(cleanup);
    win.removeEventListener("unload", onUnload);
    for (const [target, type, listener, capture] of listeners) {
      target.removeEventListener(type, listener, capture);
    }
    gBrowser.removeTabsProgressListener(progress);
    doc.removeEventListener("L10nMutationsFinished", pendingTitle);
    pendingTitle = null;
    restoreMove?.();
    if (restoreLabel) {
      restoreZenLabel(win);
    }
  };
  const cleanup = () => dispose(true);
  const onUnload = () => {
    try {
      dispose(false);
    } catch (e) {
      console.error(LOG_PREFIX, e);
    }
  };

  cleanups.add(cleanup);
  try {
    win.addEventListener("unload", onUnload, { once: true });
    for (const [target, type, listener, capture] of listeners) {
      target.addEventListener(type, listener, capture);
    }
    gBrowser.addTabsProgressListener(progress);
    restoreMove = override(
      win.gZenLittleWindow,
      "openInSpace",
      original => (aSpaceId = null) => moveToSpace(win, aSpaceId, state, original)
    );
    win.gZenWorkspaces.promiseInitialized.then(update);
    update();
  } catch (e) {
    console.error(LOG_PREFIX, e);
    cleanup();
  }
}

this.zenLinkTrafficControl = class extends ExtensionAPI {
  onStartup() {
    try {
      ({ ZenLittleWindow } = ChromeUtils.importESModule(
        "resource:///modules/zen/littlewindow/ZenLittleWindow.sys.mjs"
      ));
    } catch (e) {
      console.error(LOG_PREFIX, "no ZenLittleWindow, doing nothing", e);
      return;
    }
    const missing = ["open", "getSpaces", "isLittleWindow"].filter(
      name => typeof ZenLittleWindow[name] != "function"
    );
    if (missing.length) {
      console.error(LOG_PREFIX, `ZenLittleWindow lacks ${missing.join(", ")}, doing nothing`);
      return;
    }
    try {
      ({ ZenWindowSync } = ChromeUtils.importESModule("resource:///modules/zen/ZenWindowSync.sys.mjs"));
    } catch (e) {
      // Without it the spaces come from Zen's saved ones, and each move logs the error and runs as stock.
      console.error(LOG_PREFIX, e);
    }
    cleanups.add(
      override(ZenLittleWindow, "open", original => function (options = {}) {
        let opening = options;
        try {
          if (options.fromAnotherApplication === true && typeof options.userContextId != "number") {
            const remembered = readMemory().get(siteOf(options.url));
            if (
              typeof remembered == "number" &&
              currentSpaces().spaces.some(space => uses(space, remembered))
            ) {
              opening = { ...options, userContextId: remembered };
            }
          }
        } catch (e) {
          console.error(LOG_PREFIX, e);
        }
        return original.call(this, opening);
      })
    );

    const patch = (win, fromStartupObserver) => {
      try {
        if (ZenLittleWindow.isLittleWindow(win)) {
          patchWindow(win, fromStartupObserver);
        }
      } catch (e) {
        console.error(LOG_PREFIX, e);
      }
    };
    const observer = win => patch(win, true);
    Services.obs.addObserver(observer, "browser-delayed-startup-finished");
    cleanups.add(() => Services.obs.removeObserver(observer, "browser-delayed-startup-finished"));
    for (const win of Services.wm.getEnumerator("navigator:browser")) {
      if (win.gBrowserInit?.delayedStartupFinished) {
        patch(win, false);
      }
    }
  }

  onShutdown(isAppShutdown) {
    if (isAppShutdown) {
      return;
    }
    for (const cleanup of cleanups) {
      try {
        cleanup();
      } catch (e) {
        console.error(LOG_PREFIX, e);
      }
    }
    cleanups.clear();
  }

  getAPI() {
    return {
      zenLinkTrafficControl: {
        async getState() {
          const { ContextualIdentityService } = ChromeUtils.importESModule(
            "moz-src:///toolkit/components/contextualidentity/ContextualIdentityService.sys.mjs"
          );
          const containers = ContextualIdentityService.getPublicIdentities().map(identity => ({
            id: identity.userContextId,
            name: ContextualIdentityService.getUserContextLabel(identity.userContextId),
            colorCode: ContextualIdentityService.getContainerColorCode(identity.color),
            iconUrl: ContextualIdentityService.getContainerIconURL(identity.icon),
          }));
          let usedContainers = null;
          try {
            usedContainers = currentSpaces().spaces.map(space => space.containerTabId || 0);
          } catch {
            // Unreadable spaces: the page shows no inactive hints.
          }
          // Rules stay under the ASCII name the add-on matches by; names is what the page shows for each.
          const memory = readMemory();
          const names = Object.fromEntries([...memory.keys()].map(site => [site, displayName(site)]));
          return { sites: Object.fromEntries(memory), names, containers, usedContainers };
        },
        async setRule(site, userContextId) {
          remember(site, userContextId);
        },
        async deleteRule(site) {
          const memory = readMemory();
          memory.delete(site);
          Services.prefs.setStringPref(PREF, JSON.stringify(Object.fromEntries(memory)));
        },
      },
    };
  }
};
