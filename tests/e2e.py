"""End-to-end check of the add-on against the installed Zen, on throwaway profiles. Zen is looked for where macOS
installs it (ZEN below), so every mode but release runs on macOS only.

From the repository root, with TMPDIR outside the repository:
    uv run -q --with marionette-driver python -I tests/e2e.py [--mode MODE] [--shots dir] [scenario ...]
MODE is stock, addon, release or update; without --mode all four run.
The release mode needs no Zen and no Marionette: python3 -I tests/e2e.py --mode release
"""
import argparse
import contextlib
import hashlib
import http.cookies
import http.server
import json
import os
import pathlib
import random
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import zipfile

REPO = pathlib.Path(__file__).resolve().parent.parent
ZEN = "/Applications/Zen.app/Contents/MacOS/zen"
JS = (REPO / "tests" / "scenarios.js").read_text()
XPI_FILES = [
    "LICENSE", "icon.svg", "manifest.json", "options.css", "options.html", "options.js", "parent.js", "schema.json"
]
ADDON_ID = "zen-link-traffic-control@be1ski"
PREF = "extensions.zen-link-traffic-control.sites"
HOSTS = "zltc.test,x.zltc.test,www.x.zltc.test,y.zltc.test,z.zltc.test,e.zltc.test,u.zltc.test,q.zltc.test"

# An IDN site as the add-on stores it: испытание.zltc.test.
IDN = "xn--80akhbyknj4f.zltc.test"

# S3's 17-grapheme name as Zen shortens it on the button: the first 6, an ellipsis, the last 5.
S3_SHORT = "Work \U0001F468\u200d\U0001F469\u200d\U0001F467\u200d\U0001F466\u2026 Name"


# page_read_fail's views (VIEW): only the read error and a usable Retry; the list of a.zltc.test.
READ_FAILED = {"failed": "Couldn't load settings.", "retry": True, "labels": False, "empty": False, "rows": []}
LISTED = {"failed": None, "retry": False, "labels": True, "empty": False, "rows": ["a.zltc.test"]}


def moved(space, ctx, same_browser, url):
    """Where one copy of the page landed in the main window after a move."""
    return {"space": space, "ctx": ctx, "copies": 1, "sameBrowser": same_browser, "url": url}


# Per mode: scenario -> expected observation. A mode runs its scenarios in this order.
EXPECTED = {
    "stock": {
        "hooks": {"active": False, "wrapped": False},
        "s1_unknown": {"requests": ["A"], "label": "S1"},
        "s4_open": {"requests": ["A"]},
        "www_open": {"requests": ["A"]},
        "s7_zero": {"requests": ["A"]},
        "s7_unused": {"requests": ["A"]},
        "s7_explicit": {"requests": ["none"]},
        "internal_open": {"requests": ["A"]},
        "garbage_read": {"requests": [["A"], ["A"], ["A"], ["A"], ["A"]]},
        "s4_label": {"label": "S1", "title": "S1", "mark": "S1", "afterActivate": {"label": "S1", "title": "S1"}},
        "s5_label": {"label": S3_SHORT, "title": "S3", "mark": "S3"},
        "s7_label": {"label": "S1"},
        "s2_pick": {"afterB": {}, "afterNoId": {}, "afterZero": {}},
        "s3_other_reopen": {"memory": {}},
        "urlbar_only": {"memory": {}},
        "non_http": {"memory": {}},
        "garbage_write": {
            "memories": [
                {"x.zltc.test": "2", "q.zltc.test": "none", "y.zltc.test": -1, "s.zltc.test": "3", "f.zltc.test": 1.5},
                ["none"],
                '{"x.zltc.test":',
            ]
        },
        "pick_current": {"memory": {}},
        "s4_move": {"moved": moved("S1", "A", True, "x.zltc.test/s4m"), "stockMoves": 1, "requests": ["A"]},
        "s6_caret": {
            "moved": moved("S1", "B", True, "y.zltc.test/s6"),
            "muted": True,
            "stockMoves": 1,
            "redirects": ["B"],
            "requests": ["B"],
            "memory": {},
        },
        "button_reopen": {"moved": moved("S1", "E", True, "x.zltc.test/br"), "stockMoves": 1, "requests": ["A", "E"]},
        "live_container": {"snapshotSays": "B", "moved": moved("S2", "A", True, "x.zltc.test/lc"), "stockMoves": 1},
        "rule_after_rebind": {
            "snapshotSays": "B",
            "label": "S1",
            "moved": moved("S1", "A", True, "x.zltc.test/rr"),
            "stockMoves": 1,
            "requests": ["A"],
            "ruleE": {
                "label": "S1",
                "mark": "S1",
                "moved": moved("S1", "A", True, "e.zltc.test/re"),
                "stockMoves": 1,
                "requests": ["A"],
            },
        },
    },
    "addon": {
        "hooks": {"active": True, "wrapped": True},
        "s1_unknown": {"requests": ["A"], "label": "S1"},
        "s4_open": {"requests": ["B"]},
        "www_open": {"requests": ["B"]},
        "s7_zero": {"requests": ["none"]},
        "s7_unused": {"requests": ["A"]},
        "s7_explicit": {"requests": ["none"]},
        "internal_open": {"requests": ["A"]},
        "garbage_read": {"requests": [["A"], ["A"], ["A"], ["A"], ["A"]]},
        "s4_label": {"label": "S2", "title": "S2", "mark": "S2", "afterActivate": {"label": "S2", "title": "S2"}},
        "s5_label": {"label": S3_SHORT, "title": "S3", "mark": "S3"},
        "s7_label": {"label": "D"},
        "s8_disable": {
            "before": "S2",
            "after": {"label": "S1", "title": "S1"},
            "afterSpaceText": "S1",
            "ownOpen": False,
            "ownOpenInSpace": False,
            "afterTabSelect": "S1",
            "afterLocation": "S1",
            "later": {"label": "S1", "title": "S1"},
            "afterActivate": {"label": "S1", "title": "S1"},
        },
        "s2_pick": {
            "afterB": {"x.zltc.test": "B"},
            "afterNoId": {"x.zltc.test": "B"},
            "afterZero": {"x.zltc.test": "none"},
        },
        "s3_other_reopen": {"memory": {}},
        "urlbar_only": {"memory": {"y.zltc.test": "B"}},
        "non_http": {"memory": {}},
        "garbage_write": {
            "memories": [{"q.zltc.test": "none", "x.zltc.test": "B"}, {"x.zltc.test": "B"}, {"x.zltc.test": "B"}]
        },
        "pick_current": {"memory": {"x.zltc.test": "none"}},
        "enable_while_open": {
            "labelAfterEnable": "S2",
            "memoryAfterEnable": {},
            "memory": {"x.zltc.test": "none"},
            "label": "D",
            "listenersRestored": True,
            "memoryAfterDisablePick": {"x.zltc.test": "none"},
        },
        "s4_move": {"moved": moved("S2", "B", True, "x.zltc.test/s4m"), "stockMoves": 1, "requests": ["B"]},
        "s6_caret": {
            "moved": moved("S1", "A", False, "y.zltc.test/s6"),
            "muted": True,
            "stockMoves": 1,
            "redirects": ["B"],
            "requests": ["B", "A"],
            "memory": {},
        },
        "button_reopen": {
            "moved": moved("S1", "A", False, "x.zltc.test/br"),
            "stockMoves": 1,
            "requests": ["A", "E", "A"],
        },
        "live_container": {"snapshotSays": "B", "moved": moved("S2", "E", False, "x.zltc.test/lc"), "stockMoves": 1},
        "rule_after_rebind": {
            "snapshotSays": "B",
            "label": "S1",
            "moved": moved("S1", "A", True, "x.zltc.test/rr"),
            "stockMoves": 1,
            "requests": ["A"],
            "ruleE": {
                "label": "S2",
                "mark": "S2",
                "moved": moved("S2", "E", True, "e.zltc.test/re"),
                "stockMoves": 1,
                "requests": ["E"],
            },
        },
        "slow_move": {
            "uncommitted": True,
            "moved": moved("S2", "B", False, "x.zltc.test/slow?ms=8000"),
            "stockMoves": 1,
            "requests": ["A", "B"],
        },
        "slow_late_enable": {
            "uncommitted": True,
            "moved": moved("S2", "A", True, "x.zltc.test/slow?ms=8000"),
            "stockMoves": 1,
            "requests": ["A"],
        },
        "blank_after_load": {"moved": moved("S2", "A", True, "about:blank"), "stockMoves": 1, "requests": ["A"]},
        "blank_after_early_load": {
            "early": {"patched": False, "loaded": True, "blank": True},
            "moved": moved("S2", "A", True, "about:blank"),
            "stockMoves": 1,
            "requests": ["A"],
        },
        "reopen_blocked": {"moved": moved("S2", "A", True, "data:text/html,zltc"), "stockMoves": 1},
        "external_scheme": {
            "blank": True,
            "moved": moved("S2", "A", True, "about:blank"),
            "stockMoves": 1,
            "calls": [{"url": "zltc-e2e:zltc", "system": True, "external": True}],
        },
        "disable_during_check": {"result": None, "open": True, "stockMoves": 0, "newTabsInMain": 0},
        "rollback_fails": {"result": None, "open": True, "stockMoves": 0, "newTabsInMain": 0},
        "stay": {
            "checks": 1,
            "checkedOriginal": True,
            "secondCall": None,
            "firstCall": None,
            "open": True,
            "sameTabs": True,
            "ctx": "A",
            "stockMoves": 0,
            "newTabsInMain": 0,
            "moveAfterStay": {"moved": moved("S2", "B", False, "x.zltc.test/stay"), "stockMoves": 1},
        },
        "stale_after_check": {"results": [{"result": None, "open": True, "stockMoves": 0, "newTabsInMain": 0}] * 6},
        # Only variant 4 ends with one new tab, selected, in S2's container: the reopen is judged by its outcome, and a
        # selection that throws (variant 7) counts as refused.
        "reopen_fails": {
            "results": [
                {"attempts": 1, "moved": moved("S2", "A", True, "x.zltc.test/rf1"), "stockMoves": 1},
                {"attempts": 1, "moved": moved("S2", "A", True, "x.zltc.test/rf2"), "stockMoves": 1},
                {"attempts": 1, "moved": moved("S2", "A", True, "x.zltc.test/rf3"), "stockMoves": 1},
                {"attempts": 1, "moved": moved("S2", "B", False, "x.zltc.test/rf4"), "stockMoves": 1},
                {"attempts": 1, "moved": moved("S2", "A", True, "x.zltc.test/rf5"), "stockMoves": 1},
                {"attempts": 1, "moved": moved("S2", "A", True, "x.zltc.test/rf6"), "stockMoves": 1},
                {"attempts": 1, "moved": moved("S2", "A", True, "x.zltc.test/rf7"), "stockMoves": 1},
            ]
        },
        # Settings page: rows A-Z with their container, icon, deleted container and inactive hints.
        "page_rows": {
            "rows": [
                {"site": "a.zltc.test", "chosen": "A", "hint": None, "error": None, "icon": "A", "warn": False},
                {"site": "b.zltc.test", "chosen": "B", "hint": None, "error": None, "icon": "B", "warn": False},
                {
                    "site": "d.zltc.test",
                    "chosen": "Deleted container",
                    "hint": "Choose another container or forget this site.",
                    "error": None,
                    "icon": None,
                    "warn": True,
                },
                {
                    "site": "e.zltc.test",
                    "chosen": "E",
                    "hint": "Inactive until a space uses this container.",
                    "error": None,
                    "icon": "E",
                    "warn": False,
                },
                {
                    "site": "z.zltc.test",
                    "chosen": "Default",
                    "hint": None,
                    "error": None,
                    "icon": None,
                    "warn": False,
                },
            ],
            "optionsMatchZen": True,
            "deletedOption": {"last": True, "disabled": True, "valueIsDeletedId": True},
        },
        # A rule whose container no space of the regular window uses any more shows the inactive hint, while Zen's saved
        # spaces still say a space uses it.
        "page_rebind": {"hint": "Inactive until a space uses this container."},
        # A change writes only its site: a rule written meanwhile stays, an invalid entry goes as every write drops it.
        # The row then shows the new container: a on E with its icon and the inactive hint, d on Default without the
        # deleted container's warning and option.
        "page_change": {
            "before": ["a.zltc.test", "b.zltc.test", "d.zltc.test"],
            "status": "Saved changes for a.zltc.test.",
            "a": {
                "site": "a.zltc.test",
                "chosen": "E",
                "hint": "Inactive until a space uses this container.",
                "error": None,
                "icon": "E",
                "warn": False,
            },
            "memory": {"a.zltc.test": "E", "b.zltc.test": "B", "c.zltc.test": "B", "d.zltc.test": "G"},
            "d": {
                "site": "d.zltc.test",
                "chosen": "Default",
                "hint": None,
                "error": None,
                "icon": None,
                "warn": False,
                "deletedOption": False,
            },
            "memoryAfterZero": {"a.zltc.test": "E", "b.zltc.test": "B", "c.zltc.test": "B", "d.zltc.test": "none"},
            "zeroIsNumber": True,
        },
        # An IDN site shows as the address bar shows it, in its row and messages; its rule stays under the ASCII name.
        "page_idn": {
            "shown": ["испытание.zltc.test", "Container for испытание.zltc.test", "Forget испытание.zltc.test"],
            "status": "Saved changes for испытание.zltc.test.",
            "memory": {IDN: "B"},
        },
        # Forget removes only its site, even after a newer pick; the focus goes to the next row (and stays there through
        # the next timed read), the previous one, the empty state.
        "page_forget": {
            "afterB": {
                "rows": ["a.zltc.test", "c.zltc.test"],
                "focus": "Container for c.zltc.test",
                "status": "Forgot b.zltc.test.",
                "memory": {"a.zltc.test": "A", "c.zltc.test": "A"},
            },
            "focusKept": True,
            "afterWait": ["a.zltc.test", "c.zltc.test"],
            "afterC": {"focus": "Container for a.zltc.test", "memory": {"a.zltc.test": "A"}},
            "afterA": {"empty": True, "focus": "empty", "memory": {}},
        },
        # A memory with no valid rule shows the empty state: an array, a string, not JSON, only invalid entries, none.
        "page_empty": {"results": [True] * 5},
        # The open page follows the state without a click: a new rule, a renamed container, the spaces readable or not;
        # a refresh that changes nothing keeps the focus.
        "page_refresh": {
            "newRow": True,
            "focusKept": True,
            "renamed": True,
            "hintWithoutSpaces": None,
            "hintBack": "Inactive until a space uses this container.",
        },
        # A change made elsewhere redraws the list: the focus stays on the same control of the same site, and the error
        # of a site removed elsewhere does not come back with the site.
        "page_external": {
            "select": "Container for a.zltc.test",
            "button.forget": "Forget a.zltc.test",
            "error": "Couldn't save changes for e.zltc.test. Try again.",
            "errorAfterReadd": None,
        },
        # A failed write puts the chooser back and shows the row's error, through redraws, until the row's next
        # successful action. Only a new failed change is an alert: a redraw keeps the error and its description without
        # the role. A failed Forget gives the row its controls back and the focus to Forget, which the error describes
        # too, and the status region announces it.
        "page_write_fail": {
            "change": {
                "chosen": "A",
                "error": "Couldn't save changes for a.zltc.test. Try again.",
                "role": "alert",
                "described": True,
            },
            "afterRedraw": {
                "chosen": "A",
                "error": "Couldn't save changes for a.zltc.test. Try again.",
                "role": None,
                "described": True,
            },
            "deletedRow": {
                "chosen": "Deleted container",
                "error": "Couldn't save changes for d.zltc.test. Try again.",
                "role": "alert",
            },
            "forget": {
                "rows": ["a.zltc.test", "d.zltc.test", "n.zltc.test"],
                "error": "Couldn't forget a.zltc.test. Try again.",
                "role": None,
                "forgetDescribed": True,
                "status": "Couldn't forget a.zltc.test. Try again.",
                "disabled": [False, False],
                "focus": "Forget a.zltc.test",
            },
            "recovered": {"chosen": "E", "error": None},
            "memory": {"a.zltc.test": "E", "d.zltc.test": "G", "n.zltc.test": "B"},
        },
        # A failed read shows only the read error until a read succeeds: Retry, or a timed read while the page shows,
        # also after a row change saved while the error shows.
        "page_read_fail": {
            "openBroken": READ_FAILED,
            "hidden": True,
            "retryBroken": READ_FAILED,
            "hiddenWaits": READ_FAILED,
            "retry": LISTED,
            "failsWhileOpen": READ_FAILED,
            "selfRecovered": LISTED,
            "changeWhileFailed": {"view": LISTED, "a": "E"},
        },
        # Reads and writes run one at a time in request order; timed reads do not pile up; a read that ends while a
        # write waits is not applied; a row shows its latest choice while writes wait, and cannot change while its
        # Forget waits; reads run only while the page shows, and at once when it shows again.
        "page_queue": {
            "noOverlap": True,
            "noBacklog": True,
            "staleNotApplied": True,
            "writeRightAfterRead": True,
            "afterWrite": {"chosen": "E", "memory": {"a.zltc.test": "E"}},
            "afterStale": ["a.zltc.test"],
            "twoWrites": {
                "order": ["write-start", "write-end", "write-start", "write-end"],
                "chosen": "B",
                "error": "Couldn't save changes for a.zltc.test. Try again.",
                "memory": {"a.zltc.test": "B"},
            },
            "twoSaves": {
                "seen": ["Default"],
                "between": [["Default", False, None]],
                "chosen": "Default",
                "error": None,
                "memory": {"a.zltc.test": "none"},
            },
            "forgetPending": {"disabled": [True, True], "status": "Forgot a.zltc.test.", "rows": [], "memory": {}},
            "hiddenNoReads": True,
            "readOnShow": [True, True, True],
        },
        # The page in about:addons → the add-on → Preferences, read through the accessibility tree: a pick in Little Zen
        # and a written rule show within 3 s without a click inside the panel.
        "addons_panel": {"initial": True, "afterPick": True, "afterWrite": True, "forgetItem": True},
        # With extensions.experiments.enabled false the add-on runs without its API: the page says what to do and
        # tries no reads (each would fail and log an error).
        "page_no_api": {
            "text": "The add-on can't work while extensions.experiments.enabled is false. Set it to true in"
            " about:config, then turn the add-on off and on again.",
            "errors": 0,
        },
    },
    # No Zen: release.sh on a scratch copy, and build.sh's default output.
    "release": {
        "release_files": {
            "badTag": {"exit": 2, "outExists": False},
            "otherRepository": {"exit": 2, "outExists": False},
            "missingFile": {"failed": True, "updatesJson": False},
            "exit": 0,
            "files": ["updates.json", "zen-link-traffic-control.xpi"],
            "xpi": XPI_FILES,
            "icons": {"declared": {"48": "icon.svg", "96": "icon.svg"}, "allInXpi": True},
            "updateUrl": "https://github.com/be1ski/zen-link-traffic-control/releases/latest/download/updates.json",
            "entry": {
                "count": 1,
                "idIsXpiId": True,
                "versionIsXpiVersion": True,
                "linkIsTagLink": True,
                "hashMatches": True,
            },
            "defaultBuild": True,
        },
    },
    # Zen's own update check moves the installed 1.0.0 to the 1.0.1 of the local server's update manifest, reached
    # through a redirect as GitHub's latest/download makes; the new version routes a remembered site.
    "update": {
        "update_applies": {
            "before": "1.0.0",
            "after": "1.0.1",
            "active": True,
            "requests": ["B"],
            "memory": {"x.zltc.test": "B"},
        },
    },
}

EMPTY_STATE_TEXT = [
    "No sites yet.",
    "In Little Zen, click the container button in the address bar and choose a container. The site is remembered"
    " with it.",
]


def serve():
    """The test server. For the update mode, /latest/updates.json redirects to /download/<server.latest>/updates.json,
    as GitHub's latest/download does, and /download/<tag>/<file> serves the file from server.releases[tag]."""
    log = []

    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            url = urllib.parse.urlsplit(self.path)
            query = urllib.parse.parse_qs(url.query)
            if url.path not in ("/favicon.ico", "/__log"):
                cookie = http.cookies.SimpleCookie(self.headers.get("Cookie", "")).get("c")
                log.append({
                    "host": self.headers.get("Host", "").split(":")[0],
                    "path": url.path,
                    "cookie": cookie.value if cookie else None,
                })
            if url.path == "/redirect":
                self.send_response(302)
                self.send_header("Location", query["to"][0])
                self.end_headers()
                return
            if url.path == "/latest/updates.json":
                self.send_response(302)
                self.send_header("Location", f"/download/{self.server.latest}/updates.json")
                self.end_headers()
                return
            if url.path == "/slow":
                time.sleep(int(query["ms"][0]) / 1000)
            body, kind = b"<!doctype html><title>zltc</title>ok", "text/html"
            if url.path == "/__log":
                body, kind = json.dumps(log).encode(), "application/json"
            asset = re.fullmatch(r"/download/([^/]+)/([^/]+)", url.path)
            if asset:
                folder, name = self.server.releases.get(asset[1]), asset[2]
                if not folder or not (folder / name).is_file():
                    self.send_error(404)
                    return
                body = (folder / name).read_bytes()
                kind = "application/x-xpinstall" if name.endswith(".xpi") else "application/json"
            self.send_response(200)
            if url.path == "/set":
                self.send_header("Set-Cookie", f"c={query['c'][0]}; Domain=zltc.test; Path=/; Max-Age=86400")
            self.send_header("Content-Type", kind)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.releases, server.latest = {}, None
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def by_profile(tool, profile, *options):
    """Runs pgrep or pkill -f on the profile path, given as an extended regex with every metacharacter escaped.
    Returns the output; exit code 1 means no process matched."""
    pattern = re.sub(r"([.\[\](){}*+?^$|\\])", r"\\\1", str(profile))
    done = subprocess.run([tool, *options, "-f", "--", pattern], capture_output=True, text=True)
    if done.returncode not in (0, 1):
        raise RuntimeError(f"{tool} failed with exit code {done.returncode}: {done.stderr.strip()}")
    return done.stdout


def leftovers(profile):
    return by_profile("pgrep", profile).split()


def launch(profile, work, port):
    from marionette_driver.marionette import Marionette  # here, so the release mode runs without it

    env = {**os.environ, "MOZ_HEADLESS": "1", "MOZ_NO_REMOTE": "1", "MOZ_REMOTE_ALLOW_SYSTEM_ACCESS": "1"}
    with open(work / "zen.log", "a") as log:
        zen = subprocess.Popen(
            [ZEN, "--headless", "--no-remote", "--marionette", "--profile", str(profile)],
            stdout=log, stderr=subprocess.STDOUT, env=env,
        )
    m = Marionette(host="127.0.0.1", port=port, startup_timeout=90, socket_timeout=180)
    m.start_session()
    m.set_context("chrome")
    m.timeout.script = 120
    seen = m.execute_script('return Services.dirsvc.get("ProfD", Ci.nsIFile).path')
    if os.path.realpath(seen) != str(profile):
        raise RuntimeError(f"Marionette reached Zen on {seen}, not {profile}")
    return zen, m


def call(m, name, arg):
    return m.execute_async_script(JS, script_args=[name, arg])


def action(m, name, arg):
    result = call(m, name, arg)
    if isinstance(result, dict) and "error" in result:
        raise RuntimeError(f"{name}: {result['error']}")
    return result


def page_action(m, ctx, name, /, **args):
    return action(m, name, {"ctx": ctx, **args})


@contextlib.contextmanager
def options_tab(m, ctx):
    """Opens the add-on's options page in a new selected tab, waits until it has SETTLED, and closes it afterwards."""
    try:
        page_action(m, ctx, "openOptions")
        with in_page(m):
            wait_until(m, SETTLED)
        yield
    finally:
        page_action(m, ctx, "closeOptions")


@contextlib.contextmanager
def in_page(m):
    """Runs the block in the content context of the options page's tab, without selecting the tab."""
    url = m.execute_script(
        'return `moz-extension://${WebExtensionPolicy.getByID(arguments[0]).mozExtensionHostname}/options.html`',
        script_args=[ADDON_ID],
    )
    home = m.current_window_handle
    m.set_context("content")
    try:
        for handle in m.window_handles:
            m.switch_to_window(handle, focus=False)
            if m.get_url() == url:
                break
        else:
            raise RuntimeError(f"no tab shows {url}")
        yield
    finally:
        m.set_context("chrome")
        m.switch_to_window(home, focus=False)


def poll(get, done, ms, what=None):
    """Calls get() until done(value) holds or ms have passed; returns the last value. With what, the wait is required:
    a timeout raises, naming what was awaited and the last value."""
    end = time.monotonic() + ms / 1000
    while True:
        value = get()
        if done(value):
            return value
        if time.monotonic() > end:
            if what:
                raise RuntimeError(f"timeout after {ms} ms waiting for {what}; last value: {value!r}")
            return value
        time.sleep(0.05)


def wait_until(m, js, ms=10000):
    return poll(lambda: m.execute_script(f"return {js}"), bool, ms, js)


# Shown: the page has drawn the list, the empty state, its read error or the missing API's message.
SETTLED = "[...document.querySelectorAll('#empty, #failed, #off, #rules li')].some(e => e.checkVisibility())"
STATUS = "document.getElementById('status').textContent"
FOCUS = """(() => {
  const active = document.activeElement;
  return active === document.querySelector('#empty p') ? 'empty' : active?.getAttribute('aria-label') ?? null;
})()"""
SITES = "[...document.querySelectorAll('#rules li')].filter(li => li.checkVisibility()).map(li => li.dataset.site)"


def rows(m):
    """The shown rows: site, chosen option, hint, error, the container whose icon shows, whether the warning shows."""
    with m.using_context("chrome"):
        looks = action(m, "containers", None)
    return m.execute_script(
        """
        const [looks] = arguments;
        const shown = el => !!el && el.checkVisibility();
        const text = el => (shown(el) ? el.textContent : null);
        const rgb = color => {
          const probe = document.createElement("i");
          probe.style.color = color;
          document.body.append(probe);
          const value = getComputedStyle(probe).color;
          probe.remove();
          return value;
        };
        return [...document.querySelectorAll("#rules li")].filter(shown).map(li => {
          const select = li.querySelector("select");
          const icon = li.querySelector("span.icon");
          let name = null;
          if (shown(icon)) {
            const style = getComputedStyle(icon);
            const look = looks.find(
              l => style.maskImage.includes(l.iconUrl) && rgb(l.colorCode) === style.backgroundColor
            );
            name = look ? look.label : "unknown";
          }
          return {
            site: li.querySelector("span.site").textContent,
            chosen: select.selectedOptions[0]?.text ?? null,
            hint: text(li.querySelector("p.hint")),
            error: text(li.querySelector("p.error")),
            icon: name,
            warn: shown(li.querySelector("span.warn")),
          };
        });
        """,
        script_args=[looks],
    )


def options_of(m, site):
    return m.execute_script(
        """
        return [...document.querySelector(`li[data-site="${arguments[0]}"] select`).options].map(
          o => ({ text: o.text, value: o.value, disabled: o.disabled })
        );
        """,
        script_args=[site],
    )


def choose(m, site, text):
    """Picks the option with this text in the site's chooser, as a user does; raises unless a user could: the chooser
    shows and is enabled, and the option is enabled."""
    m.execute_script(
        """
        const [site, text] = arguments;
        const select = document.querySelector(`li[data-site="${site}"] select`);
        const option = [...(select?.options ?? [])].find(o => o.text === text);
        if (!select?.checkVisibility() || select.disabled || !option || option.disabled) {
          const state = select ? `shown ${select.checkVisibility()}, disabled ${select.disabled}` : "missing";
          const disabled = option?.disabled ?? "missing";
          throw new Error(`cannot choose ${text} for ${site}: chooser ${state}, option disabled ${disabled}`);
        }
        select.value = option.value;
        select.dispatchEvent(new Event("change", { bubbles: true }));
        """,
        script_args=[site, text],
    )


def forget(m, site):
    m.execute_script(
        'document.querySelector(`li[data-site="${arguments[0]}"] button.forget`).click()', script_args=[site]
    )


def status_after(m, previous):
    """Waits until the page announces something other than previous; returns it."""
    return wait_until(m, f"{STATUS} !== {json.dumps(previous)} && {STATUS}")


def page_rows(m, ctx):
    sites = {"b.zltc.test": "B", "a.zltc.test": "A", "z.zltc.test": "none", "e.zltc.test": "E", "d.zltc.test": "G"}
    page_action(m, ctx, "setMemory", sites=sites)
    containers = page_action(m, ctx, "containers")
    # The no-container item as Little Zen's container menu names it.
    default = m.execute_script(
        'return new Localization(["browser/zen-workspaces.ftl"], true).formatValueSync("zen-workspace-default-profile")'
    )
    zen = [[default, "0", False]] + [[c["label"], str(c["id"]), False] for c in containers]
    with options_tab(m, ctx), in_page(m):
        a = [[o["text"], o["value"], o["disabled"]] for o in options_of(m, "a.zltc.test")]
        last = options_of(m, "d.zltc.test")[-1]
        return {
            "rows": rows(m),
            "optionsMatchZen": a == zen,
            "deletedOption": {
                "last": last["text"] == "Deleted container",
                "disabled": last["disabled"],
                "valueIsDeletedId": last["value"] == str(ctx["deleted"]["G"]),
            },
        }


def page_rebind(m, ctx):
    page_action(m, ctx, "setMemory", sites={"b.zltc.test": "B"})
    page_action(m, ctx, "rebind", spaces=["S2", "S3"], to="E")
    try:
        with options_tab(m, ctx), in_page(m):
            return {"hint": row_until(m, "b.zltc.test")["hint"]}
    finally:
        page_action(m, ctx, "rebind", spaces=["S2", "S3"], to="B")


def page_change(m, ctx):
    sites = {"a.zltc.test": "A", "b.zltc.test": "B", "bad.zltc.test": "x", "d.zltc.test": "G"}
    page_action(m, ctx, "setMemory", sites=sites)
    observed = {}
    with options_tab(m, ctx):
        with in_page(m):
            observed["before"] = m.execute_script(f"return {SITES}")
        page_action(m, ctx, "editMemory", set={"c.zltc.test": "B"})
        with in_page(m):
            choose(m, "a.zltc.test", "E")
            observed["status"] = status_after(m, "")
            observed["a"] = next(r for r in rows(m) if r["site"] == "a.zltc.test")
        observed["memory"] = page_action(m, ctx, "memory")
        with in_page(m):
            choose(m, "d.zltc.test", "Default")
            status_after(m, observed["status"])
            observed["d"] = next(r for r in rows(m) if r["site"] == "d.zltc.test")
            observed["d"]["deletedOption"] = any(o["text"] == "Deleted container" for o in options_of(m, "d.zltc.test"))
        observed["memoryAfterZero"] = page_action(m, ctx, "memory")
        raw = json.loads(m.get_pref(PREF))
        observed["zeroIsNumber"] = type(raw.get("d.zltc.test")) is int and raw["d.zltc.test"] == 0
    return observed


def page_idn(m, ctx):
    page_action(m, ctx, "setMemory", sites={IDN: "A"})
    observed = {}
    with options_tab(m, ctx):
        with in_page(m):
            observed["shown"] = m.execute_script(
                """
                const li = document.querySelector(`li[data-site="${arguments[0]}"]`);
                const labels = [...li.querySelectorAll("select, button")].map(e => e.getAttribute("aria-label"));
                return [li.querySelector(".site").textContent, ...labels];
                """,
                script_args=[IDN],
            )
            choose(m, IDN, "B")
            observed["status"] = status_after(m, "")
        observed["memory"] = page_action(m, ctx, "memory")
    return observed


def page_forget(m, ctx):
    page_action(m, ctx, "setMemory", sites={"a.zltc.test": "A", "b.zltc.test": "A", "c.zltc.test": "A"})
    observed = {}
    with options_tab(m, ctx):
        page_action(m, ctx, "editMemory", set={"b.zltc.test": "B"})
        with in_page(m):
            forget(m, "b.zltc.test")
            status = status_after(m, "")
            observed["afterB"] = {
                "rows": m.execute_script(f"return {SITES}"),
                "focus": m.execute_script(f"return {FOCUS}"),
                "status": status,
            }
            # The page's own write leaves nothing for the next timed read (1 s apart) to redraw, so c's chooser keeps
            # the focus.
            observed["focusKept"] = m.execute_async_script(
                """
                const [done] = arguments;
                const select = document.activeElement;
                const label = select?.getAttribute("aria-label");
                const kept = () => label === "Container for c.zltc.test" && document.activeElement === select;
                setTimeout(() => done(kept()), 1500);
                """
            )
        observed["afterB"]["memory"] = page_action(m, ctx, "memory")
        with in_page(m):
            observed["afterWait"] = m.execute_script(f"return {SITES}")
            forget(m, "c.zltc.test")
            status = status_after(m, status)
            observed["afterC"] = {"focus": m.execute_script(f"return {FOCUS}")}
        observed["afterC"]["memory"] = page_action(m, ctx, "memory")
        with in_page(m):
            forget(m, "a.zltc.test")
            status_after(m, status)
            observed["afterA"] = {
                "empty": m.execute_script("return document.getElementById('empty').checkVisibility()"),
                "focus": m.execute_script(f"return {FOCUS}"),
            }
        observed["afterA"]["memory"] = page_action(m, ctx, "memory")
    return observed


def page_empty(m, ctx):
    results = []
    for raw in ["[]", '"x"', "not json", '{"a.zltc.test": "x", "b.zltc.test": -1}', None]:
        if raw is None:
            page_action(m, ctx, "clearMemory")
        else:
            page_action(m, ctx, "setMemory", sites=raw)
        with options_tab(m, ctx), in_page(m):
            results.append(m.execute_script(
                """
                const empty = document.getElementById("empty");
                const texts = [...empty.querySelectorAll("p")].map(p => p.textContent);
                return (
                  empty.checkVisibility() &&
                  JSON.stringify(texts) === JSON.stringify(arguments[0]) &&
                  ![...document.querySelectorAll("#rules li")].some(li => li.checkVisibility())
                );
                """,
                script_args=[EMPTY_STATE_TEXT],
            ))
    return {"results": results}


def row(m, site):
    """The site's shown row: the chosen option, the hint, the error, the error's role, whether the chooser and whether
    Forget are described by the error, whether the chooser and Forget are disabled; None when it does not show."""
    return m.execute_script(
        """
        const li = [...document.querySelectorAll("#rules li")].find(li => li.dataset.site === arguments[0]);
        if (!li?.checkVisibility()) {
          return null;
        }
        const shown = selector => {
          const el = li.querySelector(selector);
          return el?.checkVisibility() ? el : null;
        };
        const select = li.querySelector("select");
        const forget = li.querySelector("button.forget");
        const error = shown("p.error");
        const describes = control =>
          !!error &&
          (control.getAttribute("aria-describedby") ?? "").split(" ").some(id => document.getElementById(id) === error);
        return {
          chosen: select.selectedOptions[0]?.text ?? null,
          hint: shown("p.hint")?.textContent ?? null,
          error: error?.textContent ?? null,
          role: error?.getAttribute("role") ?? null,
          described: describes(select),
          forgetDescribed: describes(forget),
          disabled: [select.disabled, forget.disabled],
        };
        """,
        script_args=[site],
    )


def row_until(m, site, what="its row", done=lambda r: True, ms=3000):
    """Waits until the site's row shows and done(row) holds; returns the row. A timeout raises, naming the site, what
    was awaited and the last row."""
    return poll(lambda: row(m, site), lambda r: r is not None and done(r), ms, f"{site}: {what}")


VIEW = f"""(() => {{
  const shown = id => document.getElementById(id).checkVisibility();
  const retry = document.getElementById('retry');
  return {{
    failed: shown('failed') ? document.querySelector('#failed p').textContent : null,
    retry: retry.checkVisibility() && !retry.disabled,
    labels: shown('labels'),
    empty: shown('empty'),
    rows: {SITES},
  }};
}})()"""


def replace_api(m, functions):
    """Replaces functions of the page's browser.zenLinkTrafficControl with those of the content-context object literal,
    which may use w (the page's window), ns (the namespace), log(event) and sleep(ms). log adds [event, Date.now()] to
    w.zltcLog and the event to w.zltcAll. The originals stay on w.zltcOriginals for put_back."""
    m.execute_script(
        f"""
        const w = window.wrappedJSObject;
        const ns = w.browser.zenLinkTrafficControl;
        const log = event => {{
          w.zltcLog.push([event, Date.now()]);
          w.zltcAll.push(event);
        }};
        const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
        w.zltcOriginals ??= {{}};
        for (const [name, value] of Object.entries({functions})) {{
          w.zltcOriginals[name] ??= ns[name];
          Object.defineProperty(ns, name, {{ configurable: true, writable: true, value }});
        }}
        """
    )


def put_back(m):
    m.execute_script(
        """
        const w = window.wrappedJSObject;
        for (const [name, value] of Object.entries(w.zltcOriginals)) {
          Object.defineProperty(w.browser.zenLinkTrafficControl, name, { configurable: true, writable: true, value });
        }
        w.zltcOriginals = {};
        """
    )


FAIL_WRITES = """{
  setRule: () => Promise.reject(new Error("test")),
  deleteRule: () => Promise.reject(new Error("test")),
}"""

# page_queue's API: logs its calls' starts and ends and acts as the flags on the page's window say. zltcReadDelay: ms
# to wait after the original getState before returning, read as the read starts, so a read started earlier keeps the
# earlier delay. zltcReadExtra: a site added, at 0, to the sites of the next read only: that read takes the flag as it
# starts. zltcStaleSite: a site setRule logs "stale-row" for when its row shows. zltcWritePlan: per setRule or
# deleteRule call, "ok", "slow" (1500 ms, then the original) or "fail" (setRule only).
LOGGED = """{
  async getState() {
    log("read-start");
    w.zltcReading++;
    const delay = w.zltcReadDelay;
    const extra = w.zltcReadExtra;
    w.zltcReadExtra = null;
    try {
      const state = await w.zltcOriginals.getState.call(ns);
      await sleep(delay);
      if (extra) {
        state.wrappedJSObject.sites[extra] = 0;
      }
      return state;
    } finally {
      w.zltcReading--;
      log("read-end");
    }
  },
  async setRule(...args) {
    log("write-start");
    const rows = [...document.querySelectorAll("#rules li")];
    if (w.zltcStaleSite && rows.some(li => li.dataset.site === w.zltcStaleSite && li.checkVisibility())) {
      log("stale-row");
    }
    try {
      const plan = w.zltcWritePlan.shift() ?? "ok";
      if (plan === "fail") {
        throw new Error("test");
      }
      if (plan === "slow") {
        await sleep(1500);
      }
      return await w.zltcOriginals.setRule.call(ns, ...args);
    } finally {
      log("write-end");
    }
  },
  async deleteRule(...args) {
    log("write-start");
    try {
      if ((w.zltcWritePlan.shift() ?? "ok") === "slow") {
        await sleep(1500);
      }
      return await w.zltcOriginals.deleteRule.call(ns, ...args);
    } finally {
      log("write-end");
    }
  },
}"""

# page_read_fail's reads: each takes a second, then fails while zltcReadsBroken is set on the page's window.
SLOW_READS = """{
  async getState() {
    w.zltcReading++;
    try {
      await sleep(1000);
      if (w.zltcReadsBroken) {
        throw new Error("test");
      }
      return await w.zltcOriginals.getState.call(ns);
    } finally {
      w.zltcReading--;
    }
  },
}"""


def one_at_a_time(events):
    """Whether each call's start is followed by its own end before any other call starts."""
    calls = [event for event in events if event.endswith(("-start", "-end"))]
    starts, ends = calls[0::2], calls[1::2]
    return len(starts) == len(ends) and all(start.endswith("-start") for start in starts) and all(
        end == start.replace("-start", "-end") for start, end in zip(starts, ends)
    )


def flags(m, **values):
    """Sets flags (page_queue's, page_read_fail's) on the page's window; returns its log and the page's clock."""
    return m.execute_script(
        "const w = window.wrappedJSObject; Object.assign(w, arguments[0]); return [w.zltcLog, Date.now()];",
        script_args=[values],
    )


def kinds(entries):
    return [kind for kind, _ in entries]


def delay_after(entries, first, then):
    """Milliseconds from the first `first` entry to the next `then` entry; None when either is missing."""
    if first not in kinds(entries):
        return None
    i = kinds(entries).index(first)
    later = next((t for kind, t in entries[i + 1:] if kind == then), None)
    return None if later is None else later - entries[i][1]


def page_refresh(m, ctx):
    page_action(m, ctx, "setMemory", sites={"a.zltc.test": "A", "e.zltc.test": "E"})
    observed = {}
    with options_tab(m, ctx):
        page_action(m, ctx, "editMemory", set={"n.zltc.test": "B"})
        with in_page(m):
            sites = poll(lambda: m.execute_script(f"return {SITES}"), lambda s: "n.zltc.test" in s, 3000)
            observed["newRow"] = "n.zltc.test" in sites
            observed["focusKept"] = m.execute_async_script(
                """
                const [done] = arguments;
                const select = document.querySelector('li[data-site="a.zltc.test"] select');
                select.focus();
                setTimeout(() => done(document.activeElement === select), 2000);
                """
            )
            before = row_until(m, "e.zltc.test")["chosen"]
        try:
            page_action(m, ctx, "renameContainer", name="E", to="E2")
            with in_page(m):
                after = row_until(m, "e.zltc.test", "E2 chosen", lambda r: r["chosen"] == "E2")["chosen"]
            observed["renamed"] = before == "E" and after == "E2"
        finally:
            page_action(m, ctx, "restoreContainer", name="E")
        try:
            page_action(m, ctx, "breakSpaces")
            with in_page(m):
                e = row_until(m, "e.zltc.test", "no hint", lambda r: r["hint"] is None)
                observed["hintWithoutSpaces"] = e["hint"]
        finally:
            page_action(m, ctx, "fixSpaces")
        with in_page(m):
            observed["hintBack"] = row_until(m, "e.zltc.test", "a hint", lambda r: r["hint"] is not None)["hint"]
    return observed


def page_external(m, ctx):
    page_action(m, ctx, "setMemory", sites={"a.zltc.test": "A", "e.zltc.test": "E"})
    observed = {}
    shown = lambda: m.execute_script(f"return {SITES}")
    with options_tab(m, ctx):
        for control, added in (("select", "n.zltc.test"), ("button.forget", "o.zltc.test")):
            with in_page(m):
                m.execute_script(
                    'document.querySelector(`li[data-site="a.zltc.test"] ${arguments[0]}`).focus()',
                    script_args=[control],
                )
            page_action(m, ctx, "editMemory", set={added: "B"})
            with in_page(m):
                poll(shown, lambda s: added in s, 3000, f"{added} shown")
                observed[control] = m.execute_script(f"return {FOCUS}")
        with in_page(m):
            replace_api(m, FAIL_WRITES)
            choose(m, "e.zltc.test", "A")
            observed["error"] = row_until(m, "e.zltc.test", "an error", lambda r: r["error"] is not None)["error"]
            put_back(m)
        page_action(m, ctx, "editMemory", remove=["e.zltc.test"])
        with in_page(m):
            poll(shown, lambda s: "e.zltc.test" not in s, 3000, "e.zltc.test gone")
        page_action(m, ctx, "editMemory", set={"e.zltc.test": "E"})
        with in_page(m):
            observed["errorAfterReadd"] = row_until(m, "e.zltc.test")["error"]
    return observed


def page_write_fail(m, ctx):
    page_action(m, ctx, "setMemory", sites={"a.zltc.test": "A", "d.zltc.test": "G"})
    observed = {}
    has_error = lambda r: r["error"] is not None
    error_of = lambda r: {key: r[key] for key in ("chosen", "error", "role", "described")}
    with options_tab(m, ctx):
        with in_page(m):
            replace_api(m, FAIL_WRITES)
            choose(m, "a.zltc.test", "E")
            observed["change"] = error_of(row_until(m, "a.zltc.test", "an error", has_error))
        page_action(m, ctx, "editMemory", set={"n.zltc.test": "B"})
        with in_page(m):
            # The new row shows only after a redraw, which draws a's row and its error anew.
            poll(lambda: m.execute_script(f"return {SITES}"), lambda s: "n.zltc.test" in s, 3000, "n.zltc.test shown")
            observed["afterRedraw"] = error_of(row_until(m, "a.zltc.test"))
            choose(m, "d.zltc.test", "B")
            d = row_until(m, "d.zltc.test", "an error", has_error)
            observed["deletedRow"] = {"chosen": d["chosen"], "error": d["error"], "role": d["role"]}
            forget(m, "a.zltc.test")
            a = row_until(m, "a.zltc.test", "the forget error", lambda r: "forget" in (r["error"] or ""))
            observed["forget"] = {
                "rows": m.execute_script(f"return {SITES}"),
                "error": a["error"],
                "role": a["role"],
                "forgetDescribed": a["forgetDescribed"],
                "status": m.execute_script(f"return {STATUS}"),
                "disabled": a["disabled"],
                "focus": m.execute_script(f"return {FOCUS}"),
            }
            put_back(m)
            choose(m, "a.zltc.test", "E")
            recovered = lambda r: r["chosen"] == "E" and r["error"] is None
            a = row_until(m, "a.zltc.test", "E chosen and no error", recovered)
            observed["recovered"] = {"chosen": a["chosen"], "error": a["error"]}
        observed["memory"] = page_action(m, ctx, "memory")
    return observed


def page_read_fail(m, ctx):
    page_action(m, ctx, "setMemory", sites={"a.zltc.test": "A"})
    observed, hidden = {}, []
    view = lambda: m.execute_script(f"return {VIEW}")
    retry = lambda: m.execute_script("document.getElementById('retry').click()")
    try:
        page_action(m, ctx, "breakReads")
        with options_tab(m, ctx):
            with in_page(m):
                observed["openBroken"] = view()
            page_action(m, ctx, "selectTab", options=False)  # hidden: no timed reads
            with in_page(m):
                hidden.append(m.execute_script("return document.hidden"))
                retry()
                time.sleep(0.5)
                observed["retryBroken"] = view()
            page_action(m, ctx, "fixReads")
            time.sleep(2)
            with in_page(m):
                observed["hiddenWaits"] = view()
                hidden.append(m.execute_script("return document.hidden"))
                retry()
                observed["retry"] = poll(view, lambda v: v["failed"] is None, 1000)
            observed["hidden"] = all(hidden)
            page_action(m, ctx, "selectTab", options=True)
            page_action(m, ctx, "breakReads")
            with in_page(m):
                observed["failsWhileOpen"] = poll(view, lambda v: v["failed"] is not None, 3000)
            page_action(m, ctx, "fixReads")
            with in_page(m):
                observed["selfRecovered"] = poll(view, lambda v: v == LISTED, 3000)
                # A change from the hidden row (its chooser's popup stayed open over the error), queued behind a slow
                # failing read, is saved; once reads work, the list comes back with it.
                flags(m, zltcReading=0, zltcReadsBroken=True)
                replace_api(m, SLOW_READS)
                poll(view, lambda v: v == READ_FAILED, 3000, "the read error")
                poll(lambda: m.execute_script("return window.wrappedJSObject.zltcReading"), bool, 2000, "a read")
                m.execute_script(
                    """
                    const select = document.querySelector('li[data-site="a.zltc.test"] select');
                    select.value = [...select.options].find(o => o.text === "E").value;
                    select.dispatchEvent(new Event("change", { bubbles: true }));
                    """
                )
                status = lambda: m.execute_script(f"return {STATUS}")
                poll(status, lambda s: s == "Saved changes for a.zltc.test.", 3000, "the change saved")
                flags(m, zltcReadsBroken=False)
                shows = lambda: {"view": view(), "a": (row(m, "a.zltc.test") or {}).get("chosen")}
                observed["changeWhileFailed"] = poll(shows, lambda s: s == {"view": LISTED, "a": "E"}, 3000)
    finally:
        page_action(m, ctx, "fixReads")
    return observed


def page_queue(m, ctx):
    page_action(m, ctx, "setMemory", sites={"a.zltc.test": "A"})
    observed = {}

    def chrome(name, **args):
        with m.using_context("chrome"):
            return page_action(m, ctx, name, **args)

    def log():
        return flags(m)[0]

    with options_tab(m, ctx), in_page(m):
        flags(
            m,
            zltcLog=[],
            zltcAll=[],
            zltcReading=0,
            zltcReadDelay=0,
            zltcReadExtra=None,
            zltcStaleSite=None,
            zltcWritePlan=[],
        )
        replace_api(m, LOGGED)

        # Pile-up: reads of 2.5 s (checked not to overlap at the end, with every other call), and once they are fast
        # again no skipped timed reads follow.
        flags(m, zltcReadDelay=2500, zltcLog=[])
        time.sleep(6)
        entries, _ = flags(m, zltcReadDelay=0)
        slow_reads = kinds(entries).count("read-start") >= 2
        observed["noBacklog"] = False
        if "read-start" in kinds(entries):
            last = len(entries) - 1 - kinds(entries)[::-1].index("read-start")
            ended = poll(lambda: next((t for kind, t in log()[last:] if kind == "read-end"), None), bool, 4000)
            if ended:
                entries, _ = poll(lambda: flags(m), lambda r: r[1] > ended + 900, 2000)
                starts = [t for kind, t in entries if kind == "read-start" and ended < t <= ended + 900]
                observed["noBacklog"] = len(starts) <= 1

        # Stale snapshot: a read that ends while a write waits is not applied; the write runs right after it. The first
        # read started after the flags change is the only one that carries the extra site; the write waits behind it.
        flags(m, zltcReadDelay=2500, zltcReadExtra="stale.zltc.test", zltcStaleSite="stale.zltc.test", zltcLog=[])
        poll(log, lambda e: "read-start" in kinds(e), 3000, "the start of the read with the extra site")
        choose(m, "a.zltc.test", "E")
        stale = []

        def sample():
            seen, entries, now = m.execute_script(
                f"return [{SITES}.includes('stale.zltc.test'), window.wrappedJSObject.zltcLog, Date.now()]"
            )
            stale.append(seen)
            return entries, now

        def settled(sampled):
            entries, now = sampled
            end = next((t for kind, t in entries if kind == "write-end"), None)
            return end is not None and now > end + 1500

        entries, _ = poll(sample, settled, 10000, "the write's end and 1.5 s after it")
        observed["staleNotApplied"] = not any(stale) and "stale-row" not in kinds(entries)
        order = [kind for kind in kinds(entries) if kind in ("read-start", "read-end", "write-start")]
        first = order.index("read-start") if "read-start" in order else None
        observed["writeRightAfterRead"] = first is not None and order[first:first + 3] == [
            "read-start",
            "read-end",
            "write-start",
        ]
        observed["afterWrite"] = {"chosen": row_until(m, "a.zltc.test")["chosen"], "memory": chrome("memory")}
        flags(m, zltcReadDelay=0, zltcStaleSite=None)
        poll(lambda: m.execute_script("return window.wrappedJSObject.zltcReading"), lambda n: n == 0, 4000, "no read")
        # Once the phase's reads have ended, no read brought the extra site back.
        observed["afterStale"] = m.execute_script(f"return {SITES}")

        # Two writes on one row: the second waits for the first; the failed second leaves the first's value.
        flags(m, zltcWritePlan=["slow", "fail"], zltcLog=[])
        choose(m, "a.zltc.test", "B")
        choose(m, "a.zltc.test", "Default")
        entries = poll(log, lambda e: kinds(e).count("write-end") == 2, 6000, "the ends of two writes")
        a = row_until(m, "a.zltc.test")
        observed["twoWrites"] = {
            "order": [kind for kind in kinds(entries) if kind.startswith("write-")],
            "chosen": a["chosen"],
            "error": a["error"],
            "memory": chrome("memory"),
        }

        # Two saves on one row: while the earlier one lands, the chooser keeps showing the later choice, and between the
        # two writes the whole row (chooser, whether the icon shows, hint) shows that choice.
        flags(m, zltcWritePlan=["slow", "slow"], zltcLog=[])
        choose(m, "a.zltc.test", "E")
        choose(m, "a.zltc.test", "Default")
        seen, between = set(), set()

        def sample_choice():
            entries, text, icon, hint = m.execute_script(
                """
                const li = document.querySelector('li[data-site="a.zltc.test"]');
                const hint = li?.querySelector("p.hint");
                return [
                  window.wrappedJSObject.zltcLog,
                  li?.querySelector("select").selectedOptions[0]?.text ?? null,
                  !!li?.querySelector(".icon").checkVisibility(),
                  hint?.checkVisibility() ? hint.textContent : null,
                ];
                """
            )
            seen.add(text)
            # The second write starts only once the page has handled the first; the wrapper logs the first's end a
            # little before that, so the end alone does not say the row was redrawn.
            if kinds(entries).count("write-start") == 2 and kinds(entries).count("write-end") == 1:
                between.add((text, icon, hint))
            return entries

        poll(sample_choice, lambda e: kinds(e).count("write-end") == 2, 6000, "the ends of two slow saves")
        a = row_until(m, "a.zltc.test")
        observed["twoSaves"] = {
            "seen": sorted(seen, key=str),
            "between": [list(sample) for sample in sorted(between, key=str)],
            "chosen": a["chosen"],
            "error": a["error"],
            "memory": chrome("memory"),
        }

        # Forget waiting: until the slow delete lands, the row's chooser and Forget are disabled, so no change can
        # follow it and write the rule back; then the row goes.
        flags(m, zltcWritePlan=["slow"], zltcLog=[])
        forget(m, "a.zltc.test")
        poll(log, lambda e: "write-start" in kinds(e), 2000, "the slow delete's start")
        disabled = row_until(m, "a.zltc.test")["disabled"]
        observed["forgetPending"] = {
            "disabled": disabled,
            "status": status_after(m, "Saved changes for a.zltc.test."),
            "rows": m.execute_script(f"return {SITES}"),
            "memory": chrome("memory"),
        }

        # Hidden: no reads; a read as soon as the page shows again, whatever the timer's phase.
        m.execute_script(
            """
            const w = window.wrappedJSObject;
            window.addEventListener("visibilitychange", () => {
              if (document.visibilityState === "visible") {
                w.zltcLog.push(["shown", Date.now()]);
              }
            }, true);
            """
        )
        chrome("selectTab", options=False)
        flags(m, zltcLog=[])
        time.sleep(3)
        observed["hiddenNoReads"] = "read-start" not in kinds(log())
        observed["readOnShow"] = []
        for _ in range(3):
            time.sleep(random.uniform(0, 0.9))
            flags(m, zltcLog=[])
            chrome("selectTab", options=True)
            delay = poll(lambda: delay_after(log(), "shown", "read-start"), lambda d: d is not None, 2000)
            observed["readOnShow"].append(delay is not None and delay <= 100)
            chrome("selectTab", options=False)

        # Over the whole run, timed ticks inside the 1.5 s writes included: no call starts before the last one ended.
        # The read the last show started may still run while the page is hidden: it ends first.
        poll(lambda: m.execute_script("return window.wrappedJSObject.zltcReading"), lambda n: n == 0, 4000, "no read")
        everything = m.execute_script("return window.wrappedJSObject.zltcAll")
        observed["noOverlap"] = slow_reads and one_at_a_time(everything)
    return observed


def page_no_api(m, ctx):
    try:
        page_action(m, ctx, "experiments", enabled=False)
        with options_tab(m, ctx), in_page(m):
            # Counted from here: the page's errors over the next 2.5 s, when a read a second would log one each.
            m.execute_script(
                """
                const w = window.wrappedJSObject;
                const error = w.console.error;
                w.zltcErrors = 0;
                w.console.error = (...args) => {
                  w.zltcErrors++;
                  error.apply(w.console, args);
                };
                """
            )
            time.sleep(2.5)
            return {
                "text": m.execute_script("return document.body.innerText.trim()"),
                "errors": m.execute_script("return window.wrappedJSObject.zltcErrors"),
            }
    finally:
        page_action(m, ctx, "experiments", enabled=True)


SHOT_RULES = {"a.zltc.test": "A", "b.zltc.test": "B", "z.zltc.test": "none"}
COLOR_SCHEME = "layout.css.prefers-color-scheme.content-override"


def screenshots(m, ctx, folder):
    """Saves the main window with the about:addons panel showing SHOT_RULES: panel-light.png and panel-dark.png."""
    page_action(m, ctx, "setMemory", sites=SHOT_RULES)
    page_action(m, ctx, "openPanel")
    try:
        last = "combobox:Container for z.zltc.test"
        if last not in poll(lambda: page_action(m, ctx, "panelItems"), lambda items: last in items, 10000):
            raise RuntimeError(f"the panel does not show {last}")
        folder.mkdir(parents=True, exist_ok=True)
        for scheme, value in (("light", 1), ("dark", 0)):
            m.set_pref(COLOR_SCHEME, value)
            time.sleep(1)  # restyle, the panel's resize and a paint
            (folder / f"panel-{scheme}.png").write_bytes(m.screenshot(format="binary"))
    finally:
        m.clear_pref(COLOR_SCHEME)
        page_action(m, ctx, "closePanel")


def release_tree(dest, version=None, update_url=None):
    shutil.copytree(REPO / "src", dest / "src")
    for name in ("build.sh", "release.sh", "LICENSE"):
        shutil.copy2(REPO / name, dest)
    path = dest / "src" / "manifest.json"
    manifest = json.loads(path.read_text())
    if version:
        manifest["version"] = version
    if update_url:
        manifest["browser_specific_settings"]["gecko"]["update_url"] = update_url
    path.write_text(json.dumps(manifest, indent=2))
    return dest


def release(tree, tag, out, repository="be1ski/zen-link-traffic-control"):
    """Runs tree/release.sh <tag> <out> as the workflow does in the repository; returns its exit code."""
    env = {**os.environ, "GITHUB_REPOSITORY": repository}
    return subprocess.run([str(tree / "release.sh"), tag, str(out)], env=env).returncode


def release_files(work):
    """The release mode: a tag other than v + the manifest's version, a repository other than the update_url's, then
    that tag, on a scratch copy and on a copy without one of the add-on's files; then build.sh without arguments in
    another copy."""
    v = json.loads((REPO / "src" / "manifest.json").read_text())["version"]
    tree, out1, out2, fork = release_tree(work / "tree"), work / "out1", work / "out2", work / "fork"
    observed = {"badTag": {"exit": release(tree, f"v{v}x", out1), "outExists": out1.exists()}}
    observed["otherRepository"] = {"exit": release(tree, f"v{v}", fork, "someone/fork"), "outExists": fork.exists()}
    broken, out3 = release_tree(work / "broken"), work / "out3"
    (broken / "src" / "options.css").unlink()  # a file build.sh packs, gone: no release
    observed["missingFile"] = {
        "failed": release(broken, f"v{v}", out3) != 0,
        "updatesJson": (out3 / "updates.json").exists(),
    }
    observed["exit"] = release(tree, f"v{v}", out2)
    if observed["exit"] != 0:  # nothing to read: the mismatch shows the stage and the exit code
        observed["stoppedAt"] = f"release.sh v{v}"
        return observed
    observed["files"] = sorted(p.name for p in out2.iterdir())
    xpi = out2 / "zen-link-traffic-control.xpi"
    with zipfile.ZipFile(xpi) as archive:
        observed["xpi"] = sorted(archive.namelist())
        packed = json.loads(archive.read("manifest.json"))
    icons = packed.get("icons") or {}
    observed["icons"] = {"declared": icons, "allInXpi": all(path in observed["xpi"] for path in icons.values())}
    gecko = packed["browser_specific_settings"]["gecko"]
    observed["updateUrl"] = gecko.get("update_url")
    addons = json.loads((out2 / "updates.json").read_text())["addons"]
    entries = [(addon, update) for addon, item in addons.items() for update in item["updates"]]
    observed["entry"] = {"count": len(entries)}
    if len(entries) == 1:
        [(addon, entry)] = entries
        observed["entry"].update({
            "idIsXpiId": addon == gecko["id"],
            "versionIsXpiVersion": entry["version"] == packed["version"],
            "linkIsTagLink": entry["update_link"]
            == f"https://github.com/be1ski/zen-link-traffic-control/releases/download/v{v}/{xpi.name}",
            "hashMatches": entry["update_hash"] == "sha256:" + hashlib.sha256(xpi.read_bytes()).hexdigest(),
        })
    second = release_tree(work / "tree2")
    built = subprocess.run([str(second / "build.sh")], cwd=work).returncode == 0
    observed["defaultBuild"] = built and (second / "dist" / "zen-link-traffic-control.xpi").is_file()
    return observed


def publish(work, server):
    """Makes the update mode's releases with release.sh, 1.0.0 and 1.0.1, whose update_url is the server's
    /latest/updates.json, and registers them on the server, each updates.json changed only to link to the server's copy
    of its xpi. Returns 1.0.0's xpi."""
    base = f"http://zltc.test:{server.server_address[1]}"
    for tag in ("v1.0.0", "v1.0.1"):
        tree, out = release_tree(work / tag, tag[1:], f"{base}/latest/updates.json"), work / f"{tag}-release"
        if release(tree, tag, out):
            raise RuntimeError(f"release.sh {tag} failed")
        path = out / "updates.json"
        manifest = json.loads(path.read_text())
        for item in manifest["addons"].values():
            for update in item["updates"]:
                update["update_link"] = f"{base}/download/{tag}/zen-link-traffic-control.xpi"
        path.write_text(json.dumps(manifest))
        server.releases[tag] = out
    return server.releases["v1.0.0"] / "zen-link-traffic-control.xpi"


# Scenarios driven from here, on the options page: name -> fn(m, ctx) -> observation.
PAGE = {
    fn.__name__: fn
    for fn in [
        page_rows,
        page_rebind,
        page_change,
        page_idn,
        page_forget,
        page_empty,
        page_refresh,
        page_external,
        page_write_fail,
        page_read_fail,
        page_queue,
        page_no_api,
    ]
}


def run_mode(mode, names, shots=None):
    """Runs one mode; with a shots folder, saves the panel's screenshots after addons_panel. Returns (observations,
    error or None, work dir)."""
    work = pathlib.Path(os.path.realpath(tempfile.mkdtemp(prefix="zltc-e2e-")))
    if mode == "release":
        try:
            return {"release_files": release_files(work)}, None, work
        except Exception as e:
            return {}, f"{type(e).__name__}: {e}", work
    profile, xpi = work / "profile", work / "zen-link-traffic-control.xpi"
    observations, errors = {}, []
    server = zen = None
    try:
        server = serve()  # first, so free_port cannot hand out its port
        if mode == "update":
            xpi = publish(work, server)
            server.latest = "v1.0.1"
        else:
            subprocess.run([str(REPO / "build.sh"), str(xpi)], cwd=work, check=True)
        with zipfile.ZipFile(xpi) as archive:
            if sorted(archive.namelist()) != XPI_FILES:
                raise RuntimeError(f"xpi holds {archive.namelist()}")

        port = free_port()
        prefs = {
            "xpinstall.signatures.required": False,
            "extensions.experiments.enabled": True,
            "browser.shell.checkDefaultBrowser": False,
            "zen.welcome-screen.seen": True,
            "marionette.port": port,
            "network.proxy.type": 0,
            "dom.security.https_first": False,
            "dom.security.https_first_schemeless": False,
            "browser.sessionstore.interval": 600000,
            "network.dns.localDomains": HOSTS,
            "intl.locale.requested": "en-US",  # page_rows compares the page's English names with Zen's own strings
        }
        if mode == "update":  # the local server speaks HTTP
            prefs["extensions.checkUpdateSecurity"] = False
        profile.mkdir()
        (profile / "user.js").write_text("".join(f'user_pref("{k}", {json.dumps(v)});\n' for k, v in prefs.items()))
        zen, m = launch(profile, work, port)

        if mode in ("addon", "update"):
            installed = action(m, "install", str(xpi))
            if installed != ADDON_ID:
                raise RuntimeError(f"installed {installed}")
            m.execute_script("Services.tm.dispatchToMainThread(() => Services.startup.quit(Ci.nsIAppStartup.eForceQuit))")
            m.delete_session(send_request=False)
            deadline = time.monotonic() + 60
            while (zen.poll() is None or leftovers(profile)) and time.monotonic() < deadline:
                time.sleep(0.5)
            if zen.poll() is None or leftovers(profile):
                raise RuntimeError("restart failed")
            zen, m = launch(profile, work, port)

        ctx = action(m, "setup", {"port": server.server_address[1]})
        for name in names:
            try:
                observations[name] = PAGE[name](m, ctx) if name in PAGE else call(m, name, ctx)
            except Exception as e:  # a Marionette error, a script timeout included
                observations[name] = {"error": f"{type(e).__name__}: {e}"}
                m.execute_script("return true")  # goes on only while the session still answers
            if shots and name == "addons_panel":
                try:
                    screenshots(m, ctx, shots)
                except Exception as e:  # the mode fails, the scenario's observation stays
                    errors.append(f"screenshots after {name} into {shots}: {type(e).__name__}: {e}")
    except Exception as e:
        errors.append(f"{type(e).__name__}: {e}")
    finally:
        if zen:
            zen.kill()
            zen.wait()
        try:
            by_profile("pkill", profile, "-KILL")
            deadline = time.monotonic() + 10
            while leftovers(profile) and time.monotonic() < deadline:
                time.sleep(0.5)
            if leftovers(profile):
                errors.append(f"processes left on the profile: {leftovers(profile)}")
        except RuntimeError as e:
            errors.append(str(e))
        if server:
            server.shutdown()
    return observations, "; ".join(errors) or None, work


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--mode", choices=list(EXPECTED))
    parser.add_argument("--shots", type=pathlib.Path, help="folder for the panel's screenshots after addons_panel")
    parser.add_argument("scenarios", nargs="*")
    args = parser.parse_args()
    unknown = [n for n in args.scenarios if not any(n in table for table in EXPECTED.values())]
    if unknown:
        parser.error(f"unknown scenario: {' '.join(unknown)}")
    elsewhere = [n for n in args.scenarios if n not in EXPECTED[args.mode]] if args.mode else []
    if elsewhere:
        parser.error(f"not in the {args.mode} mode: {' '.join(elsewhere)}")
    plan = {}
    for mode in [args.mode] if args.mode else EXPECTED:
        selected = [n for n in EXPECTED[mode] if not args.scenarios or n in args.scenarios]
        if selected:
            plan[mode] = (["hooks"] if "hooks" in EXPECTED[mode] else []) + [n for n in selected if n != "hooks"]
    if not plan:
        parser.error("the selection leaves no scenario")

    kept = []
    for mode, names in plan.items():
        observations, error, work = run_mode(mode, names, args.shots and args.shots.resolve())
        matched = error is None
        if error:
            print(f"FAIL {mode}: {error}")
        for name in names:
            if observations.get(name) != EXPECTED[mode][name]:
                matched = False
                got = json.dumps(observations[name], ensure_ascii=False) if name in observations else "no observation"
                print(f"MISMATCH {mode} {name}: expected {json.dumps(EXPECTED[mode][name], ensure_ascii=False)}"
                      f" got {got}")
        if matched:
            shutil.rmtree(work)
        else:
            kept.append(work)

    if kept:
        for work in kept:
            print(f"kept {work}")
        sys.exit(1)
    if args.mode or args.scenarios:
        ran = list(dict.fromkeys(n for names in plan.values() for n in names))
        print(f"PASS (partial: {','.join(plan)} {','.join(ran)})")
    else:
        print("PASS")


if __name__ == "__main__":
    main()
