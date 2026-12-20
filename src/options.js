"use strict";

// The settings page: the remembered sites and their containers. It reads and writes only through the add-on's own API,
// looked up on browser.zenLinkTrafficControl at every call.

const SHOWN_IN = {
  h1: ["list", "empty"],
  "#intro": ["list", "empty"],
  "#list": ["list"],
  "#empty": ["empty"],
  "#failed": ["failed"],
  "#off": ["off"],
};

const rules = document.getElementById("rules");

/** The state the page shows, as getState returned it and the page's own writes changed it. */
let shown = null;
/** The key of the state the page shows; null while the read error shows, so the next read draws. */
let drawn = null;
/** Row errors by site, kept through redraws until the row's next successful action. */
const errors = new Map();
/** The latest choice by site while a write of it waits or runs: the chooser shows it, not an older saved value. */
const choices = new Map();
let queue = Promise.resolve();
/** The reads and writes waiting or running in the queue. */
let reads = 0;
let writes = 0;
let noteCount = 0;

function enqueue(job) {
  queue = queue.then(job).catch(e => console.error(e));
}

function show(view) {
  for (const [selector, views] of Object.entries(SHOWN_IN)) {
    document.querySelector(selector).hidden = !views.includes(view);
  }
}

function announce(text) {
  document.getElementById("status").textContent = text;
}

function key(state) {
  const sites = Object.keys(state.sites).sort();
  const used = state.usedContainers && [...new Set(state.usedContainers)].sort((a, b) => a - b);
  return JSON.stringify([sites.map(site => [site, state.sites[site]]), state.containers, used]);
}

/** Reads the state; a result that arrives while a write waits or runs is dropped, the read after the write shows it. */
function read() {
  reads++;
  enqueue(async () => {
    try {
      const state = await browser.zenLinkTrafficControl.getState();
      if (!writes) {
        draw(state);
      }
    } catch (e) {
      console.error(e);
      if (!writes) {
        drawn = null;
        show("failed");
      }
    } finally {
      reads--;
    }
  });
}

/**
 * Runs a write in the queue. Once it has succeeded, its row changes while it is still shown; once it has failed, the
 * row shows its saved value and the error, and failed() announces it.
 */
function write(li, call, error, done, failed) {
  const { site } = li.dataset;
  writes++;
  enqueue(async () => {
    try {
      await call();
      errors.delete(site);
      if (li.isConnected) {
        done();
        if (drawn !== null) {
          drawn = key(shown);
        }
      }
    } catch (e) {
      console.error(e);
      errors.set(site, error);
      if (li.isConnected) {
        fill(li);
        failed();
      }
    } finally {
      writes--;
    }
  });
}

/**
 * Redraws the page only when the state differs from the one it shows, so a chooser in use is left alone. A redraw
 * replaces every row: the focus goes back to the same control of the same site, and the errors of sites no longer
 * remembered go.
 */
function draw(state) {
  const next = key(state);
  if (next === drawn) {
    return;
  }
  shown = state;
  drawn = next;
  for (const site of errors.keys()) {
    if (!Object.hasOwn(state.sites, site)) {
      errors.delete(site);
    }
  }
  const focused = rules.contains(document.activeElement) ? document.activeElement : null;
  const focusedSite = focused?.closest("li").dataset.site;
  const sites = Object.keys(state.sites).sort();
  rules.replaceChildren(...sites.map(row));
  show(sites.length ? "list" : "empty");
  if (focused) {
    [...rules.children].find(li => li.dataset.site === focusedSite)?.querySelector(focused.localName).focus();
  }
}

function part(tag, className, text = "") {
  const element = document.createElement(tag);
  element.className = className;
  element.textContent = text;
  return element;
}

function note(li, className, text) {
  const p = part("p", className, text);
  p.id = `note-${++noteCount}`;
  li.append(p);
}

/** The site's row; it shows the site's name, which differs from the site for an IDN one. */
function row(site) {
  const name = shown.names[site];
  const li = document.createElement("li");
  li.dataset.site = site;
  li.dataset.name = name;
  const icon = part("span", "icon");
  const warn = part("span", "warn", "\u26A0");
  icon.setAttribute("aria-hidden", "true");
  warn.setAttribute("aria-hidden", "true");
  const select = document.createElement("select");
  select.setAttribute("aria-label", `Container for ${name}`);
  select.addEventListener("change", () => change(li, Number(select.value)));
  const forget = part("button", "forget", "Forget");
  forget.type = "button";
  forget.setAttribute("aria-label", `Forget ${name}`);
  forget.addEventListener("click", () => forgetRow(li));
  const chooser = part("span", "chooser");
  chooser.append(icon, warn, select);
  li.append(part("span", "site", name), chooser, forget);
  fill(li);
  return li;
}

function hintFor(id, deleted) {
  if (deleted) {
    return "Choose another container or forget this site.";
  }
  if (!shown.usedContainers || shown.usedContainers.includes(id)) {
    return null;
  }
  return "Inactive until a space uses this container.";
}

/**
 * Shows the row's container, the latest choice still being written or else the saved one (shown.sites keeps the saved
 * one for a failed write to go back to): the chooser, the icon, the warning, the hint and the row's error.
 */
function fill(li) {
  const { site } = li.dataset;
  const id = choices.get(site)?.id ?? shown.sites[site];
  const container = shown.containers.find(c => c.id === id);
  const deleted = id !== 0 && !container;
  const select = li.querySelector("select");
  const options = [new Option("Default", "0"), ...shown.containers.map(c => new Option(c.name, String(c.id)))];
  if (deleted) {
    const option = new Option("Deleted container", String(id), true, true);
    option.disabled = true;
    options.push(option);
  }
  select.replaceChildren(...options);
  select.value = String(id);

  const icon = li.querySelector(".icon");
  icon.hidden = !container;
  if (container) {
    icon.style.mask = `url(${JSON.stringify(container.iconUrl)}) center / contain no-repeat`;
    icon.style.backgroundColor = container.colorCode;
  }
  li.querySelector(".warn").hidden = !deleted;

  for (const p of li.querySelectorAll("p")) {
    p.remove();
  }
  const hint = hintFor(id, deleted);
  if (hint) {
    note(li, "hint", hint);
  }
  const error = errors.get(site);
  if (error) {
    note(li, "error", error);
  }
  describe(select, [...li.querySelectorAll("p")].map(p => p.id).join(" "));
  describe(li.querySelector("button.forget"), li.querySelector("p.error")?.id);
}

function describe(control, ids) {
  if (ids) {
    control.setAttribute("aria-describedby", ids);
  } else {
    control.removeAttribute("aria-describedby");
  }
}

function change(li, id) {
  const { site, name } = li.dataset;
  const choice = { id };
  choices.set(site, choice);
  const call = async () => {
    try {
      await browser.zenLinkTrafficControl.setRule(site, id);
    } finally {
      if (choices.get(site) === choice) {
        choices.delete(site);
      }
    }
  };
  const saved = () => {
    shown.sites[site] = id;
    fill(li);
    announce(`Saved changes for ${name}.`);
  };
  // Only a new failure is an alert: a redraw draws the error again without the role.
  const failed = () => li.querySelector("p.error").setAttribute("role", "alert");
  write(li, call, `Couldn't save changes for ${name}. Try again.`, saved, failed);
}

function forgetRow(li) {
  const { site, name } = li.dataset;
  const controls = li.querySelectorAll("select, button");
  // Until the delete lands the row cannot change: a change queued after it would write the rule back with no row.
  for (const control of controls) {
    control.disabled = true;
  }
  const call = async () => {
    try {
      await browser.zenLinkTrafficControl.deleteRule(site);
    } catch (e) {
      for (const control of controls) {
        control.disabled = false;
      }
      li.querySelector("button.forget").focus();
      throw e;
    }
  };
  const forgotten = () => {
    delete shown.sites[site];
    const next = li.nextElementSibling ?? li.previousElementSibling;
    li.remove();
    if (next) {
      next.querySelector("select").focus();
    } else {
      show("empty");
      document.querySelector("#empty p").focus();
    }
    announce(`Forgot ${name}.`);
  };
  // The focus is on Forget, which the error describes; the status region announces it.
  const error = `Couldn't forget ${name}. Try again.`;
  write(li, call, error, forgotten, () => announce(error));
}

if (browser.zenLinkTrafficControl) {
  document.getElementById("retry").addEventListener("click", read);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      read();
    }
  });
  // A timed read is skipped while another read waits or runs, so slow reads never pile up in front of the user's
  // actions.
  setInterval(() => {
    if (document.visibilityState === "visible" && !reads) {
      read();
    }
  }, 1000);
  read();
} else {
  // While extensions.experiments.enabled is false Zen runs the add-on without its API, and keeps it so over restarts
  // until the add-on is turned off and on again: no read could succeed.
  show("off");
}
