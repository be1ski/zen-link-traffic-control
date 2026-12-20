// Chrome-context actions and scenarios of the end-to-end check. tests/e2e.py sends this file whole
// through Marionette on every call, with the action or scenario name and its context.
const { ZenLittleWindow } = ChromeUtils.importESModule(
  "resource:///modules/zen/littlewindow/ZenLittleWindow.sys.mjs"
);
const { gZenSpaceRoutingManager } = ChromeUtils.importESModule(
  "resource:///modules/zen/spacerouting/ZenSpaceRoutingManager.sys.mjs"
);
const { ZenWindowSync } = ChromeUtils.importESModule("resource:///modules/zen/ZenWindowSync.sys.mjs");
const { AddonManager } = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");

const PREF = "extensions.zen-link-traffic-control.sites";
const ADDON_ID = "zen-link-traffic-control@be1ski";
const S3_NAME = "Work \u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466} Space Name";
const mainWindow = window;
const systemPrincipal = Services.scriptSecurityManager.getSystemPrincipal();

let C; // { port, ids: { A, B, E }, spaces: { D, S1, S2, S3 }, deleted: { G } }, from setup
let logStart = 0;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Polls fn until it returns (or resolves to) a truthy value; a promise that never settles counts as falsy. The timeout
// error carries the last error fn threw.
async function waitFor(fn, what, ms = 10000) {
  const end = Date.now() + ms;
  let lastError = null;
  while (Date.now() < end) {
    try {
      const value = await Promise.race([fn(), sleep(end - Date.now())]);
      if (value) {
        return value;
      }
    } catch (e) {
      lastError = e;
    }
    await sleep(50);
  }
  throw new Error(`timeout: ${what}` + (lastError ? `; last error: ${lastError}\n${lastError.stack}` : ""));
}

// Waits for the promise of an action already started, without starting it again; throws timeout: <what> when it has
// not settled in time.
function within(promise, what, ms = 10000) {
  let timer;
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`timeout: ${what}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// "u.zltc.test/s1" -> "http://u.zltc.test:<port>/s1"
const link = hostPath => `http://${hostPath.replace("/", `:${C.port}/`)}`;
// The names of the containers; G, a container setup created and removed again, is known too, outside C.ids.
const containerIds = () => ({ none: 0, ...C.ids, ...C.deleted });
const containerName = id => Object.entries(containerIds()).find(([, value]) => value === id)?.[0] ?? id;
const spaceLetter = uuid => Object.keys(C.spaces).find(k => C.spaces[k] === uuid) ?? null;

const serverLog = () =>
  within(
    fetch(`http://127.0.0.1:${C.port}/__log`, { cache: "no-store" }).then(response => response.json()),
    "/__log read"
  );

const getAddon = () => within(AddonManager.getAddonByID(ADDON_ID), "add-on looked up");
const disableAddon = addon => within(addon.disable(), "add-on disabled");
const enableAddon = async addon => {
  await within(addon.enable(), "add-on enabled");
  await waitFor(() => Object.hasOwn(ZenLittleWindow, "open"), "add-on hooks installed");
};

const littleWindows = () =>
  [...Services.wm.getEnumerator("navigator:browser")].filter(
    w => !w.closed && ZenLittleWindow.isLittleWindow(w)
  );

function spaceNamed(name) {
  const uuid = ZenLittleWindow.getSpaces().spaces.find(s => s.name === name)?.uuid;
  return spaceLetter(uuid) ?? name;
}

async function ready(win) {
  await waitFor(() => win.gBrowserInit?.delayedStartupFinished, "delayed startup of the little window");
  await within(win.gZenWorkspaces.promiseInitialized, "spaces of the little window");
  await sleep(300);
}

const hasLoaded = (browser, url) => browser.currentURI.spec === url && !browser.webProgress.isLoadingDocument;

function loadedAt(win, url) {
  return waitFor(() => hasLoaded(win.gBrowser.selectedBrowser, url), `${url} loaded`);
}

async function settled(win, loaded) {
  await ready(win);
  if (loaded !== null) {
    await loadedAt(win, loaded);
  }
  return win;
}

async function openLink(url, loaded = url) {
  const before = new Set(littleWindows());
  if (!gZenSpaceRoutingManager.handleExternalUri(Services.io.newURI(url), mainWindow, systemPrincipal)) {
    throw new Error(`${url} was not handed to Little Zen`);
  }
  const win = await waitFor(() => littleWindows().find(w => !before.has(w)), `little window for ${url}`);
  return settled(win, loaded);
}

function openDirect(options, loaded = options.url ?? null) {
  return settled(ZenLittleWindow.open({ openerWindow: mainWindow, ...options }), loaded);
}

async function cookiesFor(path) {
  return (await serverLog())
    .slice(logStart)
    .filter(entry => entry.path === path)
    .map(entry => entry.cookie);
}

function labelOf(win) {
  const label = win.document.getElementById("zen-little-window-open-label");
  const { id, args } = win.document.l10n.getAttributes(label);
  return {
    label: id === "zen-little-window-open-in-space" ? spaceNamed(args.space) : id,
    title: spaceNamed(label.title),
  };
}

// Waits until Fluent has applied the window's pending translations; applying one drops the label's title, which
// Zen's message lacks.
const translated = win => waitFor(() => win.document.hasPendingL10nMutations === false, "translations applied");

async function openMenu(win, id, anchorId) {
  const popup = win.document.getElementById(id);
  const shown = new Promise(resolve => popup.addEventListener("popupshown", resolve, { once: true }));
  popup.openPopup(win.document.getElementById(anchorId));
  await within(shown, `${id} shown`);
  return popup;
}

const openContainerMenu = win => openMenu(win, "zen-little-window-container-popup", "zen-little-window-container");

// Activates the menu's item and waits until its command event has reached the listeners on the menu and the menu has
// closed.
async function activateItem(popup, item, what) {
  const commanded = new Promise(resolve => {
    const onCommand = event => {
      if (event.target === item) {
        popup.removeEventListener("command", onCommand);
        resolve();
      }
    };
    popup.addEventListener("command", onCommand);
  });
  popup.activateItem(item);
  await within(commanded, what);
  await waitFor(() => popup.state === "closed", `menu closed after ${what}`);
}

async function markOf(win) {
  const popup = await openMenu(win, "zen-little-window-spaces-popup", "zen-little-window-spaces-button");
  const uuid = popup.querySelector('menuitem[checked="true"]')?.getAttribute("zen-workspace-id");
  popup.hidePopup();
  return spaceLetter(uuid);
}

async function pickContainer(win, name) {
  const id = containerIds()[name];
  const popup = await openContainerMenu(win);
  const item = popup.querySelector(`menuitem[data-usercontextid="${id}"]`);
  if (!item) {
    popup.hidePopup();
    throw new Error(`the container menu has no item for ${name}`);
  }
  await activateItem(popup, item, `command of the item for ${name}`);
  await waitFor(() => win.gBrowser.selectedTab.userContextId === id, `selected tab in container ${name}`);
}

// Picks the space in the caret menu, which starts Zen's move.
async function pickSpace(win, space) {
  const popup = await openMenu(win, "zen-little-window-spaces-popup", "zen-little-window-spaces-button");
  const item = popup.querySelector(`menuitem[zen-workspace-id="${C.spaces[space]}"]`);
  if (!item) {
    popup.hidePopup();
    throw new Error(`the spaces menu has no item for ${space}`);
  }
  popup.activateItem(item);
}

// Makes the space the main window's active one, the space a move without a space id and a new link go to.
async function activateSpace(space) {
  await within(mainWindow.gZenWorkspaces.changeWorkspaceWithID(C.spaces[space]), `switch to ${space}`);
  await waitFor(() => ZenLittleWindow.getSpaces().active?.uuid === C.spaces[space], `${space} active`);
}

const clickOpen = win => win.document.getElementById("zen-little-window-open-button").click();

// getWorkspaceFromId returns the object the window keeps (getWorkspaces copies only the array).
const liveSpace = space => ZenWindowSync.firstSyncedWindow.gZenWorkspaces.getWorkspaceFromId(C.spaces[space]);

const snapshot = win => ({
  tabs: new Set(mainWindow.gZenWorkspaces.allStoredTabs),
  key: win.gBrowser.selectedBrowser.permanentKey,
});

const arrivals = snap => mainWindow.gZenWorkspaces.allStoredTabs.filter(tab => !snap.tabs.has(tab));

async function moved(win, snap) {
  await waitFor(() => win.closed, "little window closed by the move");
  await sleep(500);
  await waitFor(
    () => arrivals(snap).every(tab => !tab.linkedBrowser.webProgress.isLoadingDocument),
    "arrived tabs loaded",
    20000
  );
  const tabs = arrivals(snap);
  if (!tabs.length) {
    throw new Error("no tab arrived in the main window");
  }
  const [tab] = tabs;
  return {
    space: spaceLetter(tab.getAttribute("zen-workspace-id")),
    ctx: containerName(tab.userContextId),
    copies: tabs.length,
    sameBrowser: tab.linkedBrowser.permanentKey === snap.key,
    url: tab.linkedBrowser.currentURI.spec.replace("http://", "").replace(`:${C.port}`, ""),
  };
}

// Counts the stock moves Zen makes, as calls of its ZenLittleWindow.openInSpace.
function spyMoves() {
  let calls = 0;
  const stock = Object.getPrototypeOf(ZenLittleWindow).openInSpace;
  ZenLittleWindow.openInSpace = function (...args) {
    calls++;
    return stock.apply(this, args);
  };
  return { count: () => calls, restore: () => delete ZenLittleWindow.openInSpace };
}

// Records, before Zen's handler starts the move, whether the page has committed nothing yet.
function watchUncommitted(win) {
  const seen = {};
  win.document.getElementById("zen-little-window-spaces-popup").addEventListener(
    "command",
    () => (seen.uncommitted = win.gBrowser.selectedBrowser.currentURI.spec === "about:blank"),
    { capture: true, once: true }
  );
  return seen;
}

// Runs the move action between a snapshot and the spy: { moved, stockMoves }.
async function move(win, act) {
  const snap = snapshot(win);
  const spy = spyMoves();
  try {
    await act();
    return { moved: await moved(win, snap), stockMoves: spy.count() };
  } finally {
    spy.restore();
  }
}

// Keeps the promise of every call of the window's openInSpace (the add-on's) from now on.
function keepMoveCalls(win) {
  const littleWindow = win.gZenLittleWindow;
  const patched = littleWindow.openInSpace;
  const calls = [];
  littleWindow.openInSpace = function (...args) {
    const call = patched.apply(this, args);
    calls.push(call);
    return call;
  };
  return { calls, restore: () => (littleWindow.openInSpace = patched) };
}

// The number of event listeners on the window, its document and the elements the add-on listens to, once no tab
// switch holds listeners of its own on the window.
async function listenerCounts(win) {
  const { document: doc, gBrowser } = win;
  await waitFor(() => !gBrowser._switcher, "tab switch finished");
  return [
    win,
    doc,
    gBrowser.tabContainer,
    doc.getElementById("zen-little-window-spaces-popup"),
    doc.getElementById("zen-little-window-container-popup"),
  ].map(target => Services.els.getListenerInfoFor(target).length);
}

// The tabs progress listeners added to the window from now on and not removed since (Gecko keeps its list private).
function watchProgressListeners(win) {
  const { gBrowser } = win;
  const stock = Object.getPrototypeOf(gBrowser);
  const live = new Set();
  gBrowser.addTabsProgressListener = listener => {
    live.add(listener);
    return stock.addTabsProgressListener.call(gBrowser, listener);
  };
  gBrowser.removeTabsProgressListener = listener => {
    live.delete(listener);
    return stock.removeTabsProgressListener.call(gBrowser, listener);
  };
  return {
    live,
    restore: () => {
      if (!win.closed) {
        delete gBrowser.addTabsProgressListener;
        delete gBrowser.removeTabsProgressListener;
      }
    },
  };
}

// An own runBeforeUnloadForTabs on the window: records the tabs of each call and answers all of them with the value
// given to resolve(stay).
function deferCheck(win) {
  const calls = [];
  const { promise, resolve } = Promise.withResolvers();
  win.gBrowser.runBeforeUnloadForTabs = tabs => {
    calls.push([...tabs]);
    return promise;
  };
  return {
    calls,
    resolve,
    restore: () => win.closed || delete win.gBrowser.runBeforeUnloadForTabs,
  };
}

const sameItems = (a, b) => a.length === b.length && a.every((item, i) => item === b[i]);

const slowRequested = () => waitFor(async () => (await cookiesFor("/slow")).length, "/slow requested");

// The memory with container ids replaced by their names; a stored value that is not JSON as is.
function memory() {
  const raw = Services.prefs.getStringPref(PREF, "{}");
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    return raw;
  }
  if (value && typeof value === "object") {
    for (const [site, id] of Object.entries(value)) {
      value[site] = containerName(id);
    }
  }
  return value;
}

// Replaces the memory: a value that names a container becomes its id, any other value is stored as is; a string is
// written as the raw preference.
function setMemory(sites) {
  if (typeof sites == "string") {
    Services.prefs.setStringPref(PREF, sites);
    return;
  }
  if (!Object.keys(sites).length) {
    Services.prefs.clearUserPref(PREF);
    return;
  }
  const ids = containerIds();
  const value = Object.fromEntries(
    Object.entries(sites).map(([site, name]) => [site, Object.hasOwn(ids, name) ? ids[name] : name])
  );
  Services.prefs.setStringPref(PREF, JSON.stringify(value));
}

// Makes target[name] throw until mendCall puts back what it replaced, kept on mainWindow between calls.
function breakCall(target, name) {
  const kept = (mainWindow.zltcKept ??= {});
  kept[name] ??= { own: Object.hasOwn(target, name), value: target[name] };
  target[name] = () => {
    throw new Error(`${name} broken by the check`);
  };
}

function mendCall(target, name) {
  const kept = mainWindow.zltcKept?.[name];
  if (!kept) {
    return;
  }
  if (kept.own) {
    target[name] = kept.value;
  } else {
    delete target[name];
  }
  delete mainWindow.zltcKept[name];
}

// Makes zltc-e2e a scheme Zen hands to an application, as a link to a mail or meeting app, through a stand-in for the
// dialog that hands such a link over: it records each call and launches nothing. A stored handler makes the scheme
// known; its web handler is never used.
function fakeApplication() {
  const scheme = "zltc-e2e";
  const handlers = Cc["@mozilla.org/uriloader/handler-service;1"].getService(Ci.nsIHandlerService);
  const info = Cc["@mozilla.org/uriloader/external-protocol-service;1"]
    .getService(Ci.nsIExternalProtocolService)
    .getProtocolHandlerInfo(scheme);
  const app = Cc["@mozilla.org/uriloader/web-handler-app;1"].createInstance(Ci.nsIWebHandlerApp);
  app.name = "zltc";
  app.uriTemplate = link("e.zltc.test/handler?u=%s");
  info.possibleApplicationHandlers.appendElement(app);
  handlers.store(info);

  const calls = [];
  const registrar = Components.manager.QueryInterface(Ci.nsIComponentRegistrar);
  const contract = "@mozilla.org/content-dispatch-chooser;1";
  const stockCid = registrar.contractIDToCID(contract);
  const cid = Services.uuid.generateUUID();
  const factory = {
    createInstance(iid) {
      const chooser = {
        handleURI(handler, uri, principal, browsingContext, triggeredExternally) {
          calls.push({ url: uri.spec, system: !!principal?.isSystemPrincipal, external: !!triggeredExternally });
        },
        QueryInterface: ChromeUtils.generateQI(["nsIContentDispatchChooser"]),
      };
      return chooser.QueryInterface(iid);
    },
    QueryInterface: ChromeUtils.generateQI(["nsIFactory"]),
  };
  registrar.registerFactory(cid, "zltc e2e chooser", contract, factory);
  return {
    scheme,
    calls,
    restore() {
      registrar.unregisterFactory(cid, factory);
      registrar.registerFactory(stockCid, "", contract, null);
      handlers.remove(info);
    },
  };
}

const optionsUrl = () =>
  `moz-extension://${WebExtensionPolicy.getByID(ADDON_ID).mozExtensionHostname}/options.html`;
const optionsTabs = () =>
  mainWindow.gBrowser.tabs.filter(tab => tab.linkedBrowser.currentURI.spec === optionsUrl());

const addonsTabs = () => mainWindow.gBrowser.tabs.filter(tab => tab.linkedBrowser.currentURI.spec === "about:addons");
// The remote browser about:addons shows the add-on's options page in, after openPanel.
const panelBrowser = () =>
  addonsTabs()[0]?.linkedBrowser.contentDocument?.querySelector("inline-options-browser browser") ?? null;

// role:name of every accessible under the panel's browser, depth first; Marionette cannot switch into the browser.
function panelItems() {
  const browser = panelBrowser();
  if (!browser) {
    throw new Error("no about:addons panel");
  }
  const svc = Cc["@mozilla.org/accessibilityService;1"].getService(Ci.nsIAccessibilityService);
  const items = [];
  const walk = accessible => {
    for (let child = accessible?.firstChild; child; child = child.nextSibling) {
      items.push(`${svc.getStringRole(child.role)}:${child.name}`);
      walk(child);
    }
  };
  walk(svc.getAccessibleFor(browser));
  return items;
}

async function openAddons() {
  const { gBrowser } = mainWindow;
  const tab = gBrowser.addTrustedTab("about:addons");
  gBrowser.selectedTab = tab;
  const addons = tab.linkedBrowser;
  await waitFor(() => hasLoaded(addons, "about:addons"), "about:addons loaded");
  await waitFor(() => addons.contentWindow.gViewController, "about:addons view controller");
  return addons;
}

const panelShows = (item, ms) =>
  waitFor(() => panelItems().includes(item), `${item} in the panel`, ms).then(() => true, () => false);

const actions = {
  async install(xpi) {
    const file = Cc["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile);
    file.initWithPath(xpi);
    const install = await within(AddonManager.getInstallForFile(file), "install of the file prepared");
    const addon = await within(install.install(), "add-on installed");
    return addon.id;
  },

  async setup({ port }) {
    C = { port };
    const { gZenWorkspaces, gBrowser, ContextualIdentityService } = mainWindow;
    await within(gZenWorkspaces.promiseInitialized, "spaces of the main window");
    await waitFor(
      () => gZenSpaceRoutingManager.shouldOpenExternalUriInLittleWindow(Services.io.newURI(link("u.zltc.test/"))),
      "external links routed to Little Zen"
    );
    const looks = { A: ["briefcase", "blue"], B: ["cart", "green"], E: ["fingerprint", "orange"] };
    const ids = {};
    for (const [name, [icon, color]] of Object.entries(looks)) {
      ids[name] = ContextualIdentityService.create(name, icon, color).userContextId;
    }
    C.ids = ids;
    const createSpace = async (name, userContextId) => {
      const created = gZenWorkspaces.createAndSaveWorkspace(name, undefined, false, userContextId);
      return (await within(created, `space ${name} created`)).uuid;
    };
    const spaces = { D: gZenWorkspaces.getWorkspaces()[0].uuid };
    spaces.S1 = await createSpace("S1", ids.A);
    spaces.S2 = await createSpace("S2", ids.B);
    spaces.S3 = await createSpace(S3_NAME, ids.B);
    C.spaces = spaces;

    const { SessionSaver } = ChromeUtils.importESModule(
      "moz-src:///browser/components/sessionstore/SessionSaver.sys.mjs"
    );
    await within(SessionSaver.run(), "session saved");
    const order = Object.values(spaces).join();
    await waitFor(
      () => ZenLittleWindow.getSpaces().spaces.map(s => s.uuid).join() === order,
      "Little Zen lists D, S1, S2, S3"
    );

    for (const [name, userContextId] of Object.entries(containerIds())) {
      for (const hostPath of [`zltc.test/set?c=${name}`, `x.zltc.test/probe-${name}`]) {
        const url = link(hostPath);
        const tab = gBrowser.addTrustedTab(url, { userContextId });
        await waitFor(
          () => tab.linkedBrowser.currentURI.spec === url && !tab.linkedBrowser.webProgress.isLoadingDocument,
          `${url} loaded in container ${name}`
        );
        gBrowser.removeTab(tab);
      }
    }
    const log = await serverLog();
    for (const name of Object.keys(containerIds())) {
      if (!log.some(entry => entry.path === `/probe-${name}` && entry.cookie === name)) {
        throw new Error(`/probe-${name} did not carry cookie ${name}: ${JSON.stringify(log)}`);
      }
    }
    const G = ContextualIdentityService.create("G", "tree", "red").userContextId;
    if (!ContextualIdentityService.remove(G)) {
      throw new Error("container G was not removed");
    }
    C.deleted = { G };
    return C;
  },

  // Page actions, called with { ctx, ...args }.

  setMemory({ sites }) {
    setMemory(sites);
  },

  // Sets the given sites to the named containers and removes the given ones, keeping every other entry as stored.
  editMemory({ set = {}, remove = [] }) {
    const value = JSON.parse(Services.prefs.getStringPref(PREF, "{}"));
    const ids = containerIds();
    for (const [site, name] of Object.entries(set)) {
      value[site] = ids[name];
    }
    for (const site of remove) {
      delete value[site];
    }
    Services.prefs.setStringPref(PREF, JSON.stringify(value));
  },

  clearMemory() {
    Services.prefs.clearUserPref(PREF);
  },

  memory() {
    return memory();
  },

  containers() {
    const { ContextualIdentityService } = mainWindow;
    return ContextualIdentityService.getPublicIdentities().map(identity => ({
      id: identity.userContextId,
      label: ContextualIdentityService.getUserContextLabel(identity.userContextId),
      iconUrl: ContextualIdentityService.getContainerIconURL(identity.icon),
      colorCode: ContextualIdentityService.getContainerColorCode(identity.color),
    }));
  },

  async openOptions() {
    const url = optionsUrl();
    const { gBrowser } = mainWindow;
    const tab = gBrowser.addTrustedTab(url);
    gBrowser.selectedTab = tab;
    await waitFor(() => hasLoaded(tab.linkedBrowser, url), `${url} loaded`);
    return url;
  },

  closeOptions() {
    for (const tab of optionsTabs()) {
      mainWindow.gBrowser.removeTab(tab, { animate: false });
    }
  },

  // Selects the options tab, or with options: false another tab of the main window, so the page shows or hides.
  async selectTab({ options }) {
    const { gBrowser } = mainWindow;
    const [page] = optionsTabs();
    if (!page) {
      throw new Error("no options tab");
    }
    const tab = options ? page : gBrowser.visibleTabs.find(t => t !== page) ?? gBrowser.addTrustedTab("about:blank");
    gBrowser.selectedTab = tab;
    await waitFor(() => gBrowser.selectedTab === tab && !gBrowser._switcher, "tab selected");
  },

  // Zen's containers, and so the add-on's reads, fail until fixReads.
  breakReads() {
    breakCall(mainWindow.ContextualIdentityService, "getPublicIdentities");
  },

  fixReads() {
    mendCall(mainWindow.ContextualIdentityService, "getPublicIdentities");
  },

  // Sets the container of the given spaces in the regular window without saving the session: Zen's saved spaces keep
  // the old one.
  rebind({ spaces, to }) {
    for (const space of spaces) {
      liveSpace(space).containerTabId = C.ids[to];
    }
  },

  // The spaces of the main window, and so the add-on's reads of them, fail until fixSpaces.
  breakSpaces() {
    breakCall(mainWindow.gZenWorkspaces, "getWorkspaces");
  },

  fixSpaces() {
    mendCall(mainWindow.gZenWorkspaces, "getWorkspaces");
  },

  renameContainer({ name, to }) {
    const { ContextualIdentityService } = mainWindow;
    const { icon, color } = ContextualIdentityService.getPublicIdentityFromId(C.ids[name]);
    ContextualIdentityService.update(C.ids[name], to, icon, color);
  },

  restoreContainer({ name }) {
    actions.renameContainer({ name, to: name });
  },

  // Sets extensions.experiments.enabled and turns the add-on off and on, as its toggle in about:addons does. Zen
  // decides whether the add-on gets its API only as the add-on starts, and keeps that answer over restarts: with false
  // the add-on runs without its API and hooks until it is turned off and on with true.
  async experiments({ enabled }) {
    Services.prefs.setBoolPref("extensions.experiments.enabled", enabled);
    const addon = await getAddon();
    await disableAddon(addon);
    if (enabled) {
      await enableAddon(addon);
    } else {
      await within(addon.enable(), "add-on enabled");
    }
  },

  // Opens about:addons → the add-on → Preferences in a new selected tab of the main window, once the panel's browser
  // has loaded the options page.
  async openPanel() {
    const addons = await openAddons();
    const view = `addons://detail/${encodeURIComponent(ADDON_ID)}/preferences`;
    await within(addons.contentWindow.gViewController.loadView(view), `${view} shown`);
    await waitFor(() => {
      const browser = panelBrowser();
      return browser?.currentURI.spec === optionsUrl() && !browser.webProgress.isLoadingDocument;
    }, "options page loaded in the about:addons panel");
  },

  panelItems() {
    return panelItems();
  },

  closePanel() {
    for (const tab of addonsTabs()) {
      mainWindow.gBrowser.removeTab(tab, { animate: false });
    }
  },
};

// name -> { memory: the precondition (container names), run() -> observation }
const scenarios = {
  hooks: {
    async run() {
      return {
        active: (await getAddon())?.isActive === true,
        wrapped: Object.hasOwn(ZenLittleWindow, "open"),
      };
    },
  },

  // An unknown site loads in the active space's container, the button names that space.
  s1_unknown: {
    memory: {},
    async run() {
      const win = await openLink(link("u.zltc.test/s1"));
      return { requests: await cookiesFor("/s1"), label: labelOf(win).label };
    },
  },

  // A remembered site loads in its container from the first request.
  s4_open: {
    memory: { "x.zltc.test": "B" },
    async run() {
      await openLink(link("x.zltc.test/s4o"));
      return { requests: await cookiesFor("/s4o") };
    },
  },

  // The site drops one leading www.
  www_open: {
    memory: { "x.zltc.test": "B" },
    async run() {
      await openLink(link("www.x.zltc.test/ww"));
      return { requests: await cookiesFor("/ww") };
    },
  },

  // A site remembered with no container opens with none.
  s7_zero: {
    memory: { "z.zltc.test": "none" },
    async run() {
      await openLink(link("z.zltc.test/s7z"));
      return { requests: await cookiesFor("/s7z") };
    },
  },

  // A container no space uses is not applied.
  s7_unused: {
    memory: { "e.zltc.test": "E" },
    async run() {
      await openLink(link("e.zltc.test/s7e"));
      return { requests: await cookiesFor("/s7e") };
    },
  },

  // An explicit container wins over the memory.
  s7_explicit: {
    memory: { "x.zltc.test": "B" },
    async run() {
      await openDirect({ url: link("x.zltc.test/s7x"), fromAnotherApplication: true, userContextId: 0 });
      return { requests: await cookiesFor("/s7x") };
    },
  },

  // Little windows Zen opens for itself are left alone.
  internal_open: {
    memory: { "x.zltc.test": "B" },
    async run() {
      await openDirect({ url: link("x.zltc.test/io") });
      return { requests: await cookiesFor("/io") };
    },
  },

  // Stored values that are not a JSON object of non-negative integers count as no memory.
  garbage_read: {
    async run() {
      const raws = [
        "not json",
        "[1]",
        JSON.stringify({ "x.zltc.test": String(C.ids.B) }),
        '{"x.zltc.test":-1}',
        '{"x.zltc.test":1.5}',
      ];
      const requests = [];
      for (const [i, raw] of raws.entries()) {
        Services.prefs.setStringPref(PREF, raw);
        await openLink(link(`x.zltc.test/g${i}`));
        requests.push(await cookiesFor(`/g${i}`));
      }
      return { requests };
    },
  },

  // The button names, and the caret menu marks, the space of the tab's container.
  s4_label: {
    memory: { "x.zltc.test": "B" },
    async run() {
      const win = await openLink(link("x.zltc.test/s4l"));
      await translated(win);
      const observed = { ...labelOf(win), mark: await markOf(win) };
      win.dispatchEvent(new win.Event("activate"));
      await translated(win);
      return { ...observed, afterActivate: labelOf(win) };
    },
  },

  // The active space wins when it uses the tab's container; the name is shortened as Zen does.
  s5_label: {
    memory: { "x.zltc.test": "B" },
    async run() {
      await activateSpace("S3");
      const win = await openLink(link("x.zltc.test/s5l"));
      await translated(win);
      return { ...labelOf(win), mark: await markOf(win) };
    },
  },

  // A page with no container names the space without one.
  s7_label: {
    memory: { "z.zltc.test": "none" },
    async run() {
      const win = await openLink(link("z.zltc.test/s7l"));
      return { label: labelOf(win).label };
    },
  },

  // Disabling the add-on puts Zen's label back, and nothing redraws it afterwards.
  s8_disable: {
    memory: { "x.zltc.test": "B" },
    async run() {
      const addon = await getAddon();
      const win = await openLink(link("x.zltc.test/s8"));
      const settledLabel = async () => {
        await translated(win);
        return labelOf(win);
      };
      const label = async () => (await settledLabel()).label;
      try {
        const before = await label();
        await disableAddon(addon);
        // Read at once: Zen's label and tooltip are back without waiting for Fluent, and stay after it has run.
        const after = labelOf(win);
        const afterSpaceText = win.document
          .querySelector('#zen-little-window-open-label [data-l10n-name="space"]')
          .textContent.replace(/[\u2068\u2069]/g, "");
        const ownOpen = Object.hasOwn(ZenLittleWindow, "open");
        const ownOpenInSpace = Object.hasOwn(win.gZenLittleWindow, "openInSpace");
        const { gBrowser } = win;
        const tab = gBrowser.selectedTab;
        gBrowser.selectedTab = gBrowser.addTrustedTab("about:blank");
        gBrowser.selectedTab = tab;
        const afterTabSelect = await label();
        const next = link("x.zltc.test/s8b");
        gBrowser.selectedBrowser.loadURI(Services.io.newURI(next), { triggeringPrincipal: systemPrincipal });
        await loadedAt(win, next);
        const afterLocation = await label();
        await sleep(1000);
        const later = await settledLabel();
        win.dispatchEvent(new win.Event("activate"));
        const afterActivate = await settledLabel();
        return {
          before,
          after,
          afterSpaceText,
          ownOpen,
          ownOpenInSpace,
          afterTabSelect,
          afterLocation,
          later,
          afterActivate,
        };
      } finally {
        await enableAddon(addon);
      }
    },
  },

  // A pill pick is remembered for the link's site, not where it redirected; an item without a container
  // id writes nothing; "Default" overwrites with 0.
  s2_pick: {
    memory: {},
    async run() {
      const target = link("y.zltc.test/s2");
      const win = await openLink(link(`www.x.zltc.test/redirect?to=${encodeURIComponent(target)}`), target);
      await pickContainer(win, "B");
      const afterB = memory();
      const popup = await openContainerMenu(win);
      const item = popup.appendChild(win.document.createXULElement("menuitem"));
      item.setAttribute("label", "Manage Containers");
      await activateItem(popup, item, "command of the item without a container id");
      const afterNoId = memory();
      await pickContainer(win, "none");
      return { afterB, afterNoId, afterZero: memory() };
    },
  },

  // Reopening the tab in a container by other means, the way Zen's pill does it, writes nothing.
  s3_other_reopen: {
    memory: {},
    async run() {
      const url = link("x.zltc.test/s3");
      const win = await openLink(url);
      const { gBrowser, TabContextMenu } = win;
      const tab = gBrowser.selectedTab;
      const item = win.document.createXULElement("menuitem");
      item.setAttribute("data-usercontextid", String(C.ids.B));
      TabContextMenu.contextTabs = [tab];
      TabContextMenu.reopenInContainer({ target: item });
      TabContextMenu.contextTabs = null;
      gBrowser.removeTab(tab, { animate: false });
      await waitFor(() => gBrowser.selectedTab.userContextId === C.ids.B, "tab reopened in B");
      await loadedAt(win, url);
      return { memory: memory() };
    },
  },

  // A window opened without a link remembers the site of the page it shows.
  urlbar_only: {
    memory: {},
    async run() {
      const win = await openDirect({});
      const url = link("y.zltc.test/uo");
      win.gBrowser.selectedBrowser.loadURI(Services.io.newURI(url), { triggeringPrincipal: systemPrincipal });
      await loadedAt(win, url);
      await pickContainer(win, "B");
      return { memory: memory() };
    },
  },

  // A link that is not http(s) has no site.
  non_http: {
    memory: {},
    async run() {
      const win = await openDirect({ url: "about:robots", fromAnotherApplication: true });
      await pickContainer(win, "B");
      return { memory: memory() };
    },
  },

  // A pick keeps the valid entries of a hand-edited memory and drops the others; a stored value that is not a JSON
  // object counts as no memory.
  garbage_write: {
    async run() {
      const raws = [
        '{"x.zltc.test":"2","q.zltc.test":0,"y.zltc.test":-1,"s.zltc.test":"3","f.zltc.test":1.5}',
        "[0]",
        '{"x.zltc.test":',
      ];
      const memories = [];
      for (const [i, raw] of raws.entries()) {
        Services.prefs.setStringPref(PREF, raw);
        const win = await openLink(link(`x.zltc.test/gw${i}`));
        await pickContainer(win, "B");
        memories.push(memory());
      }
      return { memories };
    },
  },

  // A pick is remembered even when it is the current container (Zen's menu lists "Default" at 0 too).
  pick_current: {
    memory: {},
    async run() {
      const win = await openDirect({ url: link("x.zltc.test/pc"), fromAnotherApplication: true, userContextId: 0 });
      await pickContainer(win, "none");
      return { memory: memory() };
    },
  },

  // A window that was open before the add-on started records picks once it has, and none after it is disabled again.
  enable_while_open: {
    memory: {},
    async run() {
      const addon = await getAddon();
      let progress = null;
      try {
        await disableAddon(addon);
        const win = await openLink(link("x.zltc.test/ew"));
        await pickContainer(win, "B"); // the stock pill: writes nothing
        progress = watchProgressListeners(win);
        const listenersBefore = await listenerCounts(win);
        await enableAddon(addon);
        const labelAfterEnable = labelOf(win).label;
        const memoryAfterEnable = memory();
        await pickContainer(win, "none");
        const observed = { labelAfterEnable, memoryAfterEnable, memory: memory(), label: labelOf(win).label };
        // Disabling removes every listener the add-on added; a pick then writes nothing.
        await disableAddon(addon);
        const listenersRestored = sameItems(await listenerCounts(win), listenersBefore) && progress.live.size === 0;
        await pickContainer(win, "E");
        return { ...observed, listenersRestored, memoryAfterDisablePick: memory() };
      } finally {
        progress?.restore();
        await enableAddon(addon);
      }
    },
  },

  // The button moves the page to the space of its container, one copy, no reopen.
  s4_move: {
    memory: { "x.zltc.test": "B" },
    async run() {
      const win = await openLink(link("x.zltc.test/s4m"));
      const observed = await move(win, () => clickOpen(win));
      return { ...observed, requests: await cookiesFor("/s4m") };
    },
  },

  // A caret pick of a space on another container reopens the page there, muted as it was; no memory.
  s6_caret: {
    memory: {},
    async run() {
      await activateSpace("S2");
      const target = link("y.zltc.test/s6");
      const win = await openLink(link(`x.zltc.test/redirect?to=${encodeURIComponent(target)}`), target);
      win.gBrowser.selectedTab.toggleMuteAudio();
      const snap = snapshot(win);
      const observed = await move(win, () => pickSpace(win, "S1"));
      return {
        ...observed,
        muted: arrivals(snap)[0].muted,
        redirects: await cookiesFor("/redirect"),
        requests: await cookiesFor("/s6"),
        memory: memory(),
      };
    },
  },

  // After a pill pick of a container no space uses, the button reopens the page in the active space's container.
  button_reopen: {
    memory: {},
    async run() {
      const url = link("x.zltc.test/br");
      const win = await openLink(url);
      await pickContainer(win, "E");
      await loadedAt(win, url);
      const observed = await move(win, () => clickOpen(win));
      return { ...observed, requests: await cookiesFor("/br") };
    },
  },

  // The move reads the destination's container from the regular window, not from Zen's saved spaces.
  live_container: {
    memory: {},
    async run() {
      const live = liveSpace("S2");
      live.containerTabId = C.ids.E;
      try {
        const saved = ZenLittleWindow.getSpaces().spaces.find(space => space.uuid === C.spaces.S2);
        const snapshotSays = containerName(saved.containerTabId || 0);
        const win = await openLink(link("x.zltc.test/lc"));
        const observed = await move(win, () => pickSpace(win, "S2"));
        return { snapshotSays, ...observed };
      } finally {
        live.containerTabId = C.ids.B;
      }
    },
  },

  // A rule's container that no space of the regular window uses any more is not applied, while Zen's saved spaces
  // still say S2 and S3 use it; a rule for E, which only the regular window says S2 and S3 use, is applied. The first
  // request, the button's space, the caret menu's mark and the move go by the regular window.
  rule_after_rebind: {
    memory: { "x.zltc.test": "B", "e.zltc.test": "E" },
    async run() {
      actions.rebind({ spaces: ["S2", "S3"], to: "E" });
      try {
        const saved = ZenLittleWindow.getSpaces().spaces.find(space => space.uuid === C.spaces.S2);
        const snapshotSays = containerName(saved.containerTabId || 0);
        const win = await openLink(link("x.zltc.test/rr"));
        const { label } = labelOf(win);
        const observed = await move(win, () => clickOpen(win));
        const winE = await openLink(link("e.zltc.test/re"));
        const labelE = labelOf(winE).label;
        const markE = await markOf(winE);
        const observedE = await move(winE, () => clickOpen(winE));
        const ruleE = { label: labelE, mark: markE, ...observedE, requests: await cookiesFor("/re") };
        return { snapshotSays, label, ...observed, requests: await cookiesFor("/rr"), ruleE };
      } finally {
        actions.rebind({ spaces: ["S2", "S3"], to: "B" });
      }
    },
  },

  // A move before the page has committed reopens it once, at the link, in the destination's container.
  slow_move: {
    memory: {},
    async run() {
      const win = await openLink(link("x.zltc.test/slow?ms=8000"), null);
      await slowRequested();
      const seen = watchUncommitted(win);
      const observed = await move(win, () => pickSpace(win, "S2"));
      return { uncommitted: seen.uncommitted, ...observed, requests: await cookiesFor("/slow") };
    },
  },

  // In a window that was open before the add-on started, which tab loaded the link is unknown: no reopen.
  slow_late_enable: {
    memory: {},
    async run() {
      const addon = await getAddon();
      try {
        await disableAddon(addon);
        const win = await openLink(link("x.zltc.test/slow?ms=8000"), null);
        await slowRequested();
        await enableAddon(addon);
        const seen = watchUncommitted(win);
        const observed = await move(win, () => pickSpace(win, "S2"));
        return { uncommitted: seen.uncommitted, ...observed, requests: await cookiesFor("/slow") };
      } finally {
        await enableAddon(addon);
      }
    },
  },

  // A tab that has shown a page and then about:blank is not reopened at the link.
  blank_after_load: {
    memory: {},
    async run() {
      const win = await openLink(link("x.zltc.test/bl"));
      win.gBrowser.selectedBrowser.loadURI(Services.io.newURI("about:blank"), { triggeringPrincipal: systemPrincipal });
      await loadedAt(win, "about:blank");
      const observed = await move(win, () => pickSpace(win, "S2"));
      return { ...observed, requests: await cookiesFor("/bl") };
    },
  },

  // The same when the link had loaded, and the tab had gone to about:blank, before the add-on's window unit started: a
  // delayed-startup observer added after the add-on's runs before it and holds it until then.
  blank_after_early_load: {
    memory: {},
    async run() {
      const url = link("x.zltc.test/be");
      const early = {};
      const hold = win => {
        if (ZenLittleWindow.isLittleWindow(win)) {
          early.patched = Object.hasOwn(win.gZenLittleWindow, "openInSpace");
          const browser = win.gBrowser.selectedBrowser;
          const end = Date.now() + 10000;
          Services.tm.spinEventLoopUntil("zltc e2e: link loaded before the add-on's unit", () =>
            hasLoaded(browser, url) || Date.now() > end
          );
          early.loaded = hasLoaded(browser, url);
          browser.loadURI(Services.io.newURI("about:blank"), { triggeringPrincipal: systemPrincipal });
          Services.tm.spinEventLoopUntil("zltc e2e: about:blank before the add-on's unit", () =>
            hasLoaded(browser, "about:blank") || Date.now() > end
          );
          early.blank = hasLoaded(browser, "about:blank");
        }
      };
      Services.obs.addObserver(hold, "browser-delayed-startup-finished");
      let win;
      try {
        win = await openLink(url, "about:blank");
      } finally {
        Services.obs.removeObserver(hold, "browser-delayed-startup-finished");
      }
      const observed = await move(win, () => pickSpace(win, "S2"));
      return { early, ...observed, requests: await cookiesFor("/be") };
    },
  },

  // A page the destination's container cannot load (a data: document, whose reopen Gecko blocks) moves as it is.
  reopen_blocked: {
    memory: {},
    async run() {
      const win = await openLink(link("x.zltc.test/rb"));
      const page = "data:text/html,zltc";
      win.gBrowser.selectedBrowser.loadURI(Services.io.newURI(page), { triggeringPrincipal: systemPrincipal });
      await loadedAt(win, page);
      return move(win, () => pickSpace(win, "S2"));
    },
  },

  // A link another application sent that Zen handed to an application, leaving about:blank, is not sent again by a
  // move: the tab moves as it is.
  external_scheme: {
    memory: {},
    async run() {
      const app = fakeApplication();
      try {
        const url = `${app.scheme}:zltc`;
        const win = await openLink(url, null);
        await waitFor(() => app.calls.length, "the link handed to the application");
        const blank = win.gBrowser.selectedBrowser.currentURI.spec === "about:blank";
        const observed = await move(win, () => pickSpace(win, "S2"));
        return { blank, ...observed, calls: app.calls };
      } finally {
        app.restore();
      }
    },
  },

  // Disabling the add-on while a move waits for the page's leave-page check drops the move.
  disable_during_check: {
    memory: {},
    async run() {
      const addon = await getAddon();
      const win = await openLink(link("x.zltc.test/dc"));
      const snap = snapshot(win);
      const spy = spyMoves();
      const check = deferCheck(win);
      try {
        const call = win.gZenLittleWindow.openInSpace(C.spaces.S2);
        await waitFor(() => check.calls.length, "leave-page check");
        await disableAddon(addon);
        check.resolve(false);
        const result = await within(call, "move call");
        return {
          result: result && "window",
          open: !win.closed,
          stockMoves: spy.count(),
          newTabsInMain: arrivals(snap).length,
        };
      } finally {
        check.restore();
        spy.restore();
        await enableAddon(addon);
      }
    },
  },

  // A failed reopen whose tab cannot be closed again ends with no move: Zen's move would take that tab along. The tab
  // opens in A instead of S2's B, and no tab closes.
  rollback_fails: {
    memory: {},
    async run() {
      const win = await openLink(link("x.zltc.test/rbf"));
      const { gBrowser } = win;
      const stock = Object.getPrototypeOf(gBrowser);
      gBrowser.addTab = (url, options) => stock.addTab.call(gBrowser, url, { ...options, userContextId: C.ids.A });
      gBrowser.removeTab = () => {};
      const snap = snapshot(win);
      const spy = spyMoves();
      try {
        const result = await within(win.gZenLittleWindow.openInSpace(C.spaces.S2), "move call");
        return {
          result: result && "window",
          open: !win.closed,
          stockMoves: spy.count(),
          newTabsInMain: arrivals(snap).length,
        };
      } finally {
        spy.restore();
        if (!win.closed) {
          delete gBrowser.addTab;
          delete gBrowser.removeTab;
        }
      }
    },
  },

  // When the page's leave-page check says stay, nothing is reopened or moved; a second call while the check
  // is pending does nothing; once the first call has ended, the window moves again.
  stay: {
    memory: {},
    async run() {
      const win = await openLink(link("x.zltc.test/stay"));
      const tabs = [...win.gBrowser.tabs];
      const selected = win.gBrowser.selectedTab;
      const snap = snapshot(win);
      const spy = spyMoves();
      const moves = keepMoveCalls(win);
      const check = deferCheck(win);
      let stayed;
      try {
        await pickSpace(win, "S2");
        await waitFor(() => check.calls.length, "leave-page check");
        const secondCall = await within(win.gZenLittleWindow.openInSpace(), "second move call");
        check.resolve(true);
        const firstCall = await within(moves.calls[0], "first move call");
        const open = !win.closed;
        stayed = {
          checks: check.calls.length,
          checkedOriginal: sameItems(check.calls[0], [selected]),
          secondCall,
          firstCall,
          open,
          sameTabs: open && sameItems([...win.gBrowser.tabs], tabs),
          ctx: open ? containerName(win.gBrowser.selectedTab.userContextId) : null,
          stockMoves: spy.count(),
          newTabsInMain: arrivals(snap).length,
        };
      } finally {
        check.restore();
        moves.restore();
        spy.restore();
      }
      const go = deferCheck(win);
      try {
        const moveAfterStay = await move(win, async () => {
          await pickSpace(win, "S2");
          await waitFor(() => go.calls.length, "leave-page check of the next move");
          go.resolve(false);
        });
        return { ...stayed, moveAfterStay };
      } finally {
        go.restore();
      }
    },
  },

  // A move whose page changed while its leave-page check was pending is dropped: another tab selected (sc1),
  // the page reloaded (sc2), its address changed within the same document (sc3), the destination's container changed
  // (sc4), the button's target changed (sc5); so is one whose unchanged page cannot be read again afterwards (sc6).
  stale_after_check: {
    memory: {},
    async run() {
      const variants = {
        sc1: {
          async change(win) {
            win.gBrowser.selectedTab = win.gBrowser.addTrustedTab("about:blank");
          },
        },
        sc2: {
          async change(win) {
            const browser = win.gBrowser.selectedTab.linkedBrowser;
            const before = browser.innerWindowID;
            browser.reload();
            await waitFor(() => browser.innerWindowID && browser.innerWindowID !== before, "a new page after reload");
            await loadedAt(win, link("x.zltc.test/sc2"));
          },
        },
        sc3: {
          async change(win) {
            const browser = win.gBrowser.selectedBrowser;
            const url = `${link("x.zltc.test/sc3")}#moved`;
            browser.loadURI(Services.io.newURI(url), { triggeringPrincipal: systemPrincipal });
            await waitFor(() => browser.currentURI.spec === url, "address changed within the page");
          },
        },
        sc4: {
          async change() {
            liveSpace("S2").containerTabId = C.ids.E;
          },
        },
        // A page in B, which no space uses once S2 and S3 are on E in the regular window: with S2 active, the button's
        // move reopens it in E. Activating S3, also on E, makes S3 the target: the same reopen, another space.
        sc5: {
          open: url => openDirect({ url, fromAnotherApplication: true, userContextId: C.ids.B }),
          async start(win) {
            liveSpace("S2").containerTabId = C.ids.E;
            liveSpace("S3").containerTabId = C.ids.E;
            await activateSpace("S2");
            clickOpen(win);
          },
          change: () => activateSpace("S3"),
        },
        // The page unchanged, but the check after the leave-page check throws: its read of the selected tab fails
        // once. Without the throw the move would go on.
        sc6: {
          async change(win) {
            const { gBrowser } = win;
            const { get, set } = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(gBrowser), "selectedTab");
            Object.defineProperty(gBrowser, "selectedTab", {
              configurable: true,
              get() {
                if (new Error().stack.includes("planMove@")) {
                  delete gBrowser.selectedTab;
                  throw new Error("selectedTab broken by the check");
                }
                return get.call(this);
              },
              set,
            });
          },
        },
      };
      const results = [];
      for (const [path, { open = openLink, start = win => pickSpace(win, "S2"), change }] of Object.entries(variants)) {
        await activateSpace("S1"); // a move that was not dropped went to S2
        const win = await open(link(`x.zltc.test/${path}`));
        const snap = snapshot(win);
        const spy = spyMoves();
        const moves = keepMoveCalls(win);
        const check = deferCheck(win);
        try {
          await start(win);
          await waitFor(() => check.calls.length, "leave-page check");
          await change(win);
          check.resolve(false);
          const result = await within(moves.calls[0], "move call");
          results.push({
            result: result && "window",
            open: !win.closed,
            stockMoves: spy.count(),
            newTabsInMain: arrivals(snap).length,
          });
        } finally {
          liveSpace("S2").containerTabId = C.ids.B;
          liveSpace("S3").containerTabId = C.ids.B;
          check.restore();
          moves.restore();
          spy.restore();
        }
      }
      return { results };
    },
  },

  // A reopen counts only when it ends with exactly one new tab, selected, in the destination's container and
  // the original closed; otherwise what it opened is closed and the original moves as stock. A selection that throws
  // counts as refused even when the tab got selected.
  reopen_fails: {
    memory: {},
    async run() {
      const results = [];
      for (let variant = 1; variant <= 7; variant++) {
        await activateSpace("S1"); // the move before went to S2; each link opens in S1's container A
        const win = await openLink(link(`x.zltc.test/rf${variant}`));
        const { gBrowser } = win;
        const stock = Object.getPrototypeOf(gBrowser);
        const original = gBrowser.selectedTab;
        const opened = [];
        const addTab = (url, options) => {
          const tab = stock.addTab.call(gBrowser, url, options);
          opened.push(tab);
          return tab;
        };
        const inA = options => ({ ...options, userContextId: C.ids.A });
        const fail = () => {
          throw new Error("addTab failed after opening the tab");
        };
        const variants = {
          1: () => null, // opens nothing
          2: (url, options) => addTab(url, inA(options)), // opens it in another container
          3: (url, options) => (addTab(url, inA(options)), fail()),
          4: (url, options) => (addTab(url, options), fail()), // opens it right, then throws: a success
          5: addTab, // opens it right, but the original is not closed (below)
          6: addTab, // opens it right, but it is never selected (below)
          7: addTab, // opens it right, and selecting it throws after selecting it (below)
        };
        let attempts = 0;
        gBrowser.addTab = (...args) => {
          attempts++;
          return variants[variant](...args);
        };
        if (variant === 5) {
          gBrowser.removeTab = (tab, ...rest) =>
            tab === original ? undefined : stock.removeTab.call(gBrowser, tab, ...rest);
        }
        if (variant >= 6) {
          const { get, set } = Object.getOwnPropertyDescriptor(stock, "selectedTab");
          Object.defineProperty(gBrowser, "selectedTab", {
            configurable: true,
            get,
            set(tab) {
              if (!opened.includes(tab)) {
                set.call(this, tab);
              } else if (variant === 7) {
                set.call(this, tab);
                throw new Error("selecting the tab failed after selecting it");
              }
            },
          });
        }
        try {
          const observed = await move(win, () => pickSpace(win, "S2"));
          results.push({ attempts, ...observed });
        } catch (e) {
          results.push({ attempts, error: String(e) });
        } finally {
          if (!win.closed) {
            delete gBrowser.addTab;
            delete gBrowser.removeTab;
            delete gBrowser.selectedTab;
          }
        }
      }
      return { results };
    },
  },

  // The options page in about:addons → the add-on → Preferences follows the state without a click inside the panel: a
  // pick in Little Zen once the main window has the focus again, and a rule written with no focus or visibility change.
  addons_panel: {
    memory: { "a.zltc.test": "A" },
    async run() {
      try {
        await actions.openPanel();
        const initial = await panelShows("combobox:Container for a.zltc.test", 10000);
        const win = await openLink(link("x.zltc.test/ap"));
        await pickContainer(win, "B");
        win.close();
        await waitFor(() => win.closed, "little window closed");
        mainWindow.focus();
        const afterPick = await panelShows("combobox:Container for x.zltc.test", 3000);
        actions.editMemory({ set: { "n.zltc.test": "B" } });
        const afterWrite = await panelShows("combobox:Container for n.zltc.test", 3000);
        const forgetItem = panelItems().includes("pushbutton:Forget a.zltc.test");
        return { initial, afterPick, afterWrite, forgetItem };
      } finally {
        actions.closePanel();
      }
    },
  },

  // Zen's own update check, the one about:addons → gear → "Check for Updates" runs, installs the
  // newer version the update manifest names; that version's hook then routes a remembered site.
  update_applies: {
    memory: { "x.zltc.test": "B" },
    async run() {
      const before = (await getAddon()).version;
      const oldOpen = ZenLittleWindow.open;
      let addon;
      try {
        const page = (await openAddons()).contentDocument;
        const options = await waitFor(() => {
          const element = page.querySelector("addon-page-options");
          return typeof element?.checkForUpdates === "function" && element;
        }, "about:addons page options");
        // A rejected check ends the wait with its own error; a check that resolves leaves the outcome to the wait.
        const failed = options.checkForUpdates().then(() => new Promise(() => {}));
        addon = await Promise.race([
          waitFor(
            async () => {
              const current = await getAddon();
              const hooked = Object.hasOwn(ZenLittleWindow, "open") && ZenLittleWindow.open !== oldOpen;
              return current?.version === "1.0.1" && current.isActive && hooked && current;
            },
            "the add-on updated to 1.0.1 and running",
            30000
          ),
          failed,
        ]);
      } finally {
        actions.closePanel(); // closes every about:addons tab
      }
      await openLink(link("x.zltc.test/up"));
      return {
        before,
        after: addon.version,
        active: addon.isActive,
        requests: await cookiesFor("/up"),
        memory: memory(),
      };
    },
  },
};

async function run(name, arg) {
  if (Object.hasOwn(actions, name)) {
    if (arg?.ctx) {
      C = arg.ctx;
    }
    return actions[name](arg);
  }
  if (!Object.hasOwn(scenarios, name)) {
    throw new Error(`unknown scenario ${name}`);
  }
  C = arg;
  const scenario = scenarios[name];
  for (const win of littleWindows()) {
    win.close();
  }
  await waitFor(() => !littleWindows().length, "little windows closed");
  if (scenario.memory) {
    setMemory(scenario.memory);
  }
  await activateSpace("S1");
  logStart = (await serverLog()).length;
  return scenario.run();
}

const [name, arg, done] = arguments;
run(name, arg).then(done, e => done({ error: e + "\n" + e.stack }));
