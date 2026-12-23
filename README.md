<picture>
  <source media="(prefers-color-scheme: dark)" srcset="design/brand/header-dark.svg">
  <img alt="apart: your real browser, for your terminal agent" src="design/brand/header-light.svg" width="100%">
</picture>

Drive your real, signed-in Chrome from the terminal.

[![npm](https://img.shields.io/npm/v/apart-browser)](https://www.npmjs.com/package/apart-browser) [![Chrome Web Store](https://img.shields.io/chrome-web-store/v/aejkpibmfgojapfgoplgnokmblmacgpe?label=chrome%20web%20store)](https://chromewebstore.google.com/detail/apart/aejkpibmfgojapfgoplgnokmblmacgpe)

> **Installed the extension from the Chrome Web Store?** It needs the `apart` command line tool to do anything. Install it with `npm install -g apart-browser`, then run `apart setup`. See [Install](#install).

`apart repl` runs a Playwright-style script against tabs it opens in **your own Chrome**, with your cookies and logged-in sessions, and prints what it saw. It is a plain command line tool: call it yourself, from a shell script, or from any coding agent that can run terminal commands (Claude Code, Codex, Cursor and others). It has two parts, installed separately: the `apart` command from npm, and the [apart extension](https://chromewebstore.google.com/detail/apart/aejkpibmfgojapfgoplgnokmblmacgpe) from the Chrome Web Store.

```bash
apart repl '
const pg = await openTab("https://github.com/notifications");
const s = await snapshot(pg, { interactive: true });
console.log(s.tree);
await pg.screenshot({ path: "inbox.jpg", type: "jpeg", quality: 60 });
console.log("DIR=" + pwd);
await closeTab(pg);
'
```

## How it works

```
terminal ── apart repl ──▶ daemon (Node, ~/.apart/daemon.sock)
                              │  runs your script in a vm sandbox
                              │  page.* calls become DevTools Protocol commands
                              ▼
                        ws://127.0.0.1:27170  ◀── Chrome extension (MV3, chrome.debugger)
                                                     opens tabs in an "apart" tab group,
                                                     attaches the debugger, relays commands
```

- **Daemon.** Started on demand by the CLI and kept running. It listens on a Unix socket (mode 0600) for scripts and on a loopback WebSocket for the extension. Scripts run in a `node:vm` context with only the documented globals: no `require`, no `process`, and a filesystem view confined to the per-run directory.
- **Extension.** Dials the daemon, answers pings so Chrome keeps the service worker alive, and executes tab and `chrome.debugger` requests. Tabs it opens come to the front so you can watch, are grouped under "apart", and stay open when the script ends so the next run on that site reuses them (with `keep-tabs` off they close, and Chrome returns to the tab you were on). Tabs a script is still using close if the daemon goes away.
- **Reading pages.** `snapshot()` injects a small script into an isolated world that walks the DOM, computes ARIA roles and accessible names, and prints a tree with refs (`[ref=e12]`) for every interactive element. `snapshot().diff` shows what changed since the previous snapshot, ignoring ref renumbering.

No browser fork, no remote debugging port and no cloud service are involved: everything runs on your machine, through an extension you add yourself.

### Your browsers, or headless

Each run uses one browser:

- **Your browsers** (`--browser chrome`, `--browser arc`, …): any Chromium-based browser you have added the extension to, such as Chrome, Arc, Dia, Brave or Edge, signed in as you. You can watch it work. Several can be connected at once.
- **Headless** (`--headless`): a hidden Chrome the daemon starts itself, with its own signed-out profile in `~/.apart/headless-profile`. It needs no extension and works while your browsers are closed. The daemon talks to it over a pipe, not a network port, starts it on the first headless run and closes it after five idle minutes.

The daemon names each connected browser after its app (`chrome`, `arc`, `dia`, `brave`, `edge`).

Each profile runs its own copy of the extension, so with the extension added to several profiles, all of them connect at once, each named after the profile: a Chrome profile called Work is `chrome-work`, and Home is `chrome-home`. A browser with only one profile is plain `chrome`. Plain `chrome` also still works with several profiles: it means the one Chrome says you used last. Rename a profile in Chrome and its apart name follows. To pick a name yourself, such as `work`, set it in that profile's extension Settings.

```bash
apart daemon status                        # what is connected, by name
apart repl --browser chrome-work           # one run in the Work profile
apart config default-browser chrome-home   # make another profile the default
```

The default can also be picked in any profile's extension Settings.

If the profile a run asks for isn't running, apart opens a window in that profile and waits for its extension to connect. If the profile is running but its extension hasn't reconnected yet, apart waits rather than open a second window. This works for any profile apart has seen connected before, and for profiles of a browser in its usual folder. Each profile needs the extension added once.

To learn which profile a connection comes from, the extension stores a marker in its own cache storage (Chrome doesn't tell extensions their profile). The daemon finds that marker among the profile folders, reads the profile names from the browser's `Local State` file, and remembers each profile's folder in `~/.apart/profiles.json`. If it can't find the folder (a browser it doesn't know installed somewhere unusual, say), the profile is numbered instead: `chrome-2`.

Runs without a flag use your default browser. `apart setup` asks for it the first time; change it later in the extension's Settings or with `apart config default-browser <name>`. Scripts in different browsers run at the same time; scripts in the same browser run one after another. Every run appears in the Activity page of each connected browser.

Safari is not supported: it gives extensions no way to control tabs, and its automation mode runs in a separate, signed-out window.

### The extension

Add it from the [Chrome Web Store](https://chromewebstore.google.com/detail/apart/aejkpibmfgojapfgoplgnokmblmacgpe); it works in Chrome, Arc, Dia, Brave, Edge and other Chromium-based browsers, and the store keeps it up to date. On its own it does nothing: it needs the `apart` command line tool (`npm install -g apart-browser`).

- **Toolbar popup.** Whether the terminal can reach Chrome right now, and the last three runs. When it is not connected, it shows the command to start apart, with a Copy button and a Check now button.
- **Activity.** Every run with the pages it opened, which browser it used, how long it took and any error, searchable and filterable by result, browser, time and sort order. Headless runs made while Chrome was closed show up the next time the extension connects. Successful runs that open nothing (such as an agent's readiness check) are left out.
- **Settings.** Connection details, the default browser, whether tabs stay open when a script ends, the daemon port, a setup checklist, and what apart keeps: the last 200 runs, with page addresses stripped of query strings and fragments, stored in this browser and in `~/.apart/history.json`. Clearing it there removes both.

Tabs apart opens sit in a pink "apart" tab group, so they are easy to tell apart from yours.

### Watching and taking over

While a script drives a tab in your browser, that tab shows:

- **A glow** around the edges of the page, so you can tell at a glance which tab apart is working in. It is pink while apart works, amber with an Offline tag while the script has the tab offline (`setOffline(true)`), and grey while you have taken over.
- **A cursor** that moves to each point apart clicks, hovers or drags, with a ripple on every click.
- **A Take over button** in a small pill at the bottom. Press it and apart stops at its next step, so you can sign in, solve a captcha or fix something yourself. It works inside pop-up dialogs too. The glow turns grey and the button becomes **Resume**; press it to hand control back. The script's output says when you paused and resumed. Paused time does not count toward the script's time limit or its waits. A pause that lasts more than 15 minutes ends the script, and closing the paused tab resumes it.

apart stops between steps, never in the middle of one, so a key or mouse button is never left held down. If you paused while apart was about to click, it finds the element again before clicking, in case you scrolled or the page changed.

The glow, cursor and pill are not part of the page as the script sees it: they are left out of snapshots, screenshots and PDFs, and clicks pass through the pill. They disappear when the script ends, including from tabs kept open for the next run, and on their own within a few seconds if apart stops unexpectedly. Headless runs show none of this, since nobody is watching. The page itself can find the overlay's `<apart-overlay>` element in its DOM, but cannot see inside it or press its button.

To drive tabs without any of this, turn it off with `apart config overlay off` or in the extension's Settings ("Show that apart is working"). It takes effect from the next run. With it off, sites have no apart element to find, and you can no longer pause a run from the tab.

## Requirements

- macOS, Linux or Windows 10/11, Node.js 22 or newer
- Google Chrome, Arc, Dia, Brave, Edge or another Chromium-based browser (Chromium 125 or newer)

## Install

1. Install the command line tool:

   ```bash
   npm install -g apart-browser   # or: yarn global add apart-browser
   ```

2. Add the extension from the [Chrome Web Store](https://chromewebstore.google.com/detail/apart/aejkpibmfgojapfgoplgnokmblmacgpe), once in each browser you want apart to use.

3. Choose your default browser and check everything:

   ```bash
   apart setup
   apart doctor
   ```

The npm package is called `apart-browser`, and the command it installs is `apart`. `apart setup` asks which browser runs should use by default (pass `--browser <name>` to skip the question), opens the store page in that browser on macOS and Windows if the extension is not there yet (`--no-open` skips that), and waits until the browser connects (Ctrl+C skips the wait).

The store updates the extension on its own, and a new version can take a few days to pass review, so for a while after a release the extension and the command line tool may be a version apart. `apart doctor` says which side to update: `apart update` when the extension is newer, or nothing when the store update is still on its way (**Update** in `chrome://extensions`, with Developer mode on, fetches it sooner).

**Updates.** The extension updates itself from the store. The command line tool does not install updates on its own, but it tells you when one is out: once a day the daemon asks the npm registry for the newest version, and then `apart repl` prints one line on stderr (at most once a day), `apart doctor` and `apart daemon status` show it, and the extension's popup shows a Copy button. `apart update` installs it with the tool you installed apart with (npm, Yarn, pnpm, Volta or Bun) and restarts the daemon if it is idle. Set `APART_NO_UPDATE_CHECK=1` to turn the check off; it is also off when `CI` is set. In a git checkout, `apart update` runs `git pull --ff-only`, `yarn install` and `yarn build` instead, and stops if the checkout has uncommitted changes.

**Moving from the unpacked extension.** Earlier versions had you load the extension unpacked from `~/.apart/extension`. Add the store version, then remove the unpacked one in `chrome://extensions` and delete `~/.apart/extension`. The store copy is a different extension, so its own settings (a custom browser name or port) need setting again; run history carries over through `~/.apart/history.json`.

**Without the store.** To test a local build, or in a browser that cannot reach the Chrome Web Store, work from a checkout (`./install.sh`), open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and choose the folder `apart extension-path` prints.

`doctor` starts the daemon, checks the extension and the browser for headless runs, and tells you what, if anything, is missing. Chrome shows an "apart is debugging this browser" bar while a script runs; that is Chrome's standard notice for `chrome.debugger`.

To uninstall: `apart daemon stop`, `npm uninstall -g apart-browser`, remove apart in `chrome://extensions`, then delete `~/.apart` (settings and run history) and `~/.local/bin/aside` if you made it.

## Using it from an agent

Any agent that can run shell commands can use apart. `apart guide` prints everything an agent needs: how to write a script, how tabs are shared between agents, when to use your browser or headless, and what to do when something fails. So the only thing to tell your agent, in your project's `CLAUDE.md` or `AGENTS.md`, is:

```markdown
To read or act on a web page, use apart. Run `apart guide` first and follow it.
```

`apart --help` starts with the same pointer, so an agent that finds the command on its own is sent to the guide too.

### Tabs and agents

Each run belongs to an agent. apart takes the name from `--agent <name>`, then the `APART_AGENT` environment variable, then the Claude Code session (each Claude Code session counts as its own agent). Inside Claude Code, an `--agent` name is scoped to the session (`claude-<session>:<name>`), so two sessions that both use `--agent research` stay apart. `APART_AGENT` is shared on purpose: every session with the same value is the same agent, so one session can hand its tabs to the next. Runs with none of these have no agent.

Ownership needs the extension to match the CLI's version; `apart doctor` says which one to update.

With `keep-tabs` on, a tab a run leaves open belongs to its agent. Other agents never reuse it in `openTab`, and `attachBrowserTab` and `attachActiveBrowserTab` refuse it with an error naming the owner, so two agents working on the same site each keep their own tab. `listBrowserTabs()` shows the owner as `agent`. Tabs left by runs with no agent are free for any run to use.

An agent lets go of its tabs when it ends. apart records the agent's process (`APART_AGENT_PID` if you set it, otherwise the Claude Code process, except for shared `APART_AGENT` names, which outlive any one session), and once that process has exited, the tabs stay open but any run can use them. Without a known process, ownership lasts until the tab closes or the browser restarts.

Subagents started by one Claude Code session share its session and its process, so apart cannot tell them apart. Have each subagent pass its own `--agent` name if they should not share tabs. Their tabs are then let go when the whole session ends.

### Site access

Some sites are locked to scripts until you say otherwise: webmail, password managers, banks, payment and cloud consoles, and code hosts such as GitHub. A script that tries one stops with an error naming the site. To let scripts in, click the apart icon in the browser's toolbar and choose **Allow for 1 hour** next to the site. The popup also offers this for the site in the tab you are looking at, and **Lock now** closes it early. Restarting the browser closes every site you allowed.

The extension's Settings, under **Site access**, hold two lists for each browser:

- **Locked sites.** Add your own bank, or remove a site your scripts use unattended, such as in a scheduled job.
- **Allowed sites.** Choose *Scripts may use only the sites I list* to limit a browser. With `localhost` as the only entry, scripts can use that browser for local development and nothing else.

A site covers its subdomains, and `localhost` covers `127.0.0.1` and `[::1]`. The extension enforces both lists itself, and only its own popup and Settings can change them, so neither a script nor the daemon can. Headless runs are not affected: they are signed out and never use your profile.

If a tab moves to a refused site while a script runs, through a link or a redirect, the extension lets go of it. A refused site inside a frame is left out of snapshots, and its network traffic is not reported, but it still shows in screenshots and PDFs of the page around it. When the frame and the page share a parent domain, such as `mail.example.com` inside `docs.example.com`, the browser runs them together and the extension cannot separate them, so the whole page is refused until you allow the framed site.

### Private connection

By default the extension reaches apart through a port on your computer (27170). Another program could take that port while apart is not running and pose as it, even from another account. To close that gap, run `apart setup`, then turn on **Use the private connection** in the extension's Settings. The browser asks you once to allow it. From then on the browser starts apart's own helper and never uses the port: if the helper is missing or apart is not running, the extension waits instead of falling back.

The daemon itself still listens on the port, for browsers that have not turned this on, so it cannot start while another program holds that port.

The setting belongs to one browser profile, so turn it on in each. `apart setup` adds a small file to the `NativeMessagingHosts` folder of each browser it finds (on Windows, a registry entry for Chrome, Chromium and Edge) that points to `~/.apart/native-host/`. To undo it, turn the setting off and delete `io.github.e6uka.apart.json` from those folders.

### Optional: gstack

If you use [gstack](https://github.com/garrytan/gstack), its `/browse`, `/scrape`, `/qa` and `/design-review` skills can run through apart instead of gstack's own browser, so their runs appear in apart's Activity page. They look for a command named `aside` (on `PATH` or at `~/.local/bin/aside`), so install apart under that name as well:

```bash
apart setup --gstack
```

This adds `~/.local/bin/aside` as a second link to the same binary. It is never created by default, and the installer skips it if a different program already uses that name. gstack calls `aside repl` without a flag, so its skills use apart's default browser: headless, or your Chrome. With your Chrome as the default and the extension not connected, they fall back to gstack's own headless browser as before. To undo it, delete `~/.local/bin/aside`.

## CLI

| Command | What it does |
| --- | --- |
| `apart repl '<js>'` | Run a script. Also `--file script.js`, `--file -` (stdin), `--timeout <ms>` (default 120 s), `--browser <name>` (or `--headless`, `--chrome`) to pick the browser for this run, `--agent <name>` to say which agent is running it (see [Tabs and agents](#tabs-and-agents)). Exit code is always 0; the last line is `[ok 1.2s]` or `[error …]`. |
| `apart setup` | Choose the default browser (`--browser <name>` skips the question), open the extension's store page in it if needed (`--no-open` skips that) and wait for the browser to connect (`--no-wait` skips that). `--gstack` also links `~/.local/bin/aside` for gstack. |
| `apart guide` | Print the guide for coding agents: how to write scripts, the script globals, the tab rules and what to do when something fails, plus the agent name this shell's runs belong to. |
| `apart config default-browser <name>` | Set the browser runs use without a flag. `apart config` shows the current settings. |
| `apart config overlay on\|off` | Whether tabs apart drives in your browser show the glow, cursor and Take over button (on, the default). Off removes them, including Take over. Also in the extension's Settings. |
| `apart config keep-tabs on\|off` | Whether tabs a script opened in your Chrome stay open when it ends, so later runs reuse them (on, the default), or close (off). Also in the extension's Settings. |
| `apart daemon start\|stop\|status\|restart` | Manage the background daemon. `repl` starts it automatically. `status --json` prints the status as JSON. |
| `apart update` | Install the newest version from npm with the tool apart was installed with (in a git checkout: pull and rebuild), then restart the daemon if no script is running. |
| `apart doctor` | Check Node, the install, the daemon, each connected browser and the browser for headless runs, and say how to fix each problem. `--json` prints the result as JSON; the exit code is 1 when something needs fixing. |
| `apart extension-path` | In a checkout, print the built extension folder to load unpacked. Installed from npm, it points to the Chrome Web Store instead. |
| `apart skills list` | Prints that no skills are installed (kept for gstack compatibility). |
| `apart exec` | Not supported; apart has no autonomous agent. |

`setup`, `doctor`, `daemon status` and `--help` use colour in a terminal. Colour is off when the output is piped, when `NO_COLOR` is set or when `TERM=dumb`; `FORCE_COLOR=1` turns it on. `repl` output never changes shape: in a terminal only its last line is coloured, and piped it is plain text, as agents see it. The designs for these screens are in [design/cli](design/cli).

Logs: `~/.apart/logs/daemon.log`. Run directories: `~/.apart/runs/<timestamp>/` (the last 50 are kept). Run history: `~/.apart/history.json`. Settings: `~/.apart/config.json`. Last update check: `~/.apart/update-check.json`. Profile names and folders: `~/.apart/profiles.json`. Headless browser profile: `~/.apart/headless-profile/`. Set `APART_CHROME` to choose which Chrome or Chromium headless runs use, and `APART_NO_UPDATE_CHECK=1` to stop the daily update check.

## Script API

Each `repl` call is a fresh session. Variables do not persist between calls. Tabs the script opened stay open when it ends, for later runs to reuse, unless `keep-tabs` is off; headless tabs always close.

**Session**

- `page` — the most recently opened or attached tab (`null` if none)
- `tabs` — all tabs attached in this session
- `openTab(url, { newTab? })` → `Page` — open a tab in the "apart" group, switch to it in your Chrome (headless has nothing to switch), and wait for it to load. If an earlier run by the same agent, or by no agent, left a tab for the same site open in the group (`linkedin.com` and `www.linkedin.com` count as one site), apart switches to that tab and loads `url` there instead of opening another. Pass `{ newTab: true }` to always open a new one.
- `closeTab(page)` — close a tab you opened (a borrowed tab is only detached). Tabs you don't close stay open when the script ends, unless `keep-tabs` is off.
- `listBrowserTabs()` → `[{ targetId, url, title, active, agent? }]` — tabs already open in Chrome; `agent` names the agent a kept tab belongs to
- `attachBrowserTab(targetId)`, `attachActiveBrowserTab()` → `Page` — work in an existing tab (not one another agent kept)
- `getTabByTargetId(targetId)`
- `snapshot(page, { interactive?: boolean })` → `{ tree, diff }`
- `annotatedScreenshot(page)` → `{ base64Image }` — PNG with ref labels drawn on the page
- `installPageScript(page, source)` — run `source` before every new document in that tab
- `fetch(url, init)` — runs inside the current page, so it carries that site's cookies
- `fs` (`readFile`, `writeFile`, `mkdir`, `readdir`, `stat`, `rm`, `copyFile`, `exists`), `path`, `pwd`, `Buffer`, `sleep(ms)`, `display(imageBytes)`, `console.log`

**Page**

- `goto(url, { timeout, waitUntil, referer })`, `reload({ timeout, waitUntil })`, `goBack({ timeout, waitUntil })`, `goForward({ timeout, waitUntil })` → the page's `Response`, or `null` when the navigation stays on the same document (a `#hash` change) or loads nothing from the network (`about:blank`). An HTTP error such as a 404 does not throw: check `response.status()` or `response.ok()`. After a redirect the response is the final one; `response.request().redirectedFrom()` leads back through the hops
- `waitUntil` is `"load"` (default), `"domcontentloaded"`, `"networkidle"` (load, then 500 ms with no requests running) or, for `goto` only, `"commit"`
- `url()`, `title()`, `content()`
- `evaluate(fnOrString, ...args)` — in the page's main world; return JSON-serialisable values
- `locator(css | "e12" | "f1e3" | "[ref=e12]")`, `getByRole(role, { name, exact })`, `getByLabel(text)`, `getByText(text)`, `getByPlaceholder(text)`, `getByTestId(id)`
- `frameLocator(selector)` → `FrameLocator`, `frames()` → `[{ ref, name, url }]` — see [Frames](#frames)
- `fill`, `click`, `dblclick`, `type`, `press`, `check`, `uncheck`, `hover`, `focus`, `selectOption`, `setInputFiles`, `textContent`, `innerText`, `innerHTML`, `inputValue`, `getAttribute`, `isVisible` — shortcuts taking a selector
- `on(event, handler)`, `once(event, handler)`, `off(event, handler)`, `waitForEvent(event, { timeout, predicate })`, `waitForDownload()` — events are `"dialog"`, `"download"`, `"console"`, `"pageerror"`, `"request"`, `"response"`, `"requestfinished"`, `"requestfailed"` and `"websocket"`, see [Dialogs](#dialogs), [Downloads](#downloads), [Console](#console) and [Network](#network)
- `consoleMessages()`, `pageErrors()` → the last 200 console messages and uncaught errors, including ones logged before the script asked
- `waitForRequest(urlOrPredicate, { timeout })`, `waitForResponse(urlOrPredicate, { timeout })` — match by exact URL, glob (`"**/api/*"`), RegExp or function
- `waitForSelector(sel, { state, timeout })`, `waitForURL(pattern)`, `waitForLoadState("load" | "domcontentloaded" | "networkidle")`, `waitForFunction(fn)`, `waitForTimeout(ms)`
- `screenshot({ path, type: "png" | "jpeg" | "webp", quality, fullPage, clip })` → `Buffer`
- `pdf({ path, format, landscape, printBackground, margin, pageRanges })` → `Buffer`
- `setViewportSize({ width, height })`, `bringToFront()`, `keyboard.press(key)`, `keyboard.type(text)`, `keyboard.insertText(text)`, `mouse.click(x, y)`
- `setOffline(offline)`, `isOffline()` — cut the tab off from the network (Chrome DevTools' Offline mode) or bring it back. It covers the page, its frames and its workers: requests fail, `navigator.onLine` is `false` and the page gets `offline` and `online` events. Other tabs stay online, and apart brings the tab back online when the script lets go of it.
- `_sendToTarget(method, params)` — raw DevTools Protocol command. In your own browser, commands that reach beyond the tab's site are refused, such as `Network.getAllCookies` and the `Fetch`, `Storage` and `Target` domains; headless runs allow them

**Locator**

`click`, `dblclick`, `hover`, `focus`, `fill`, `clear`, `type`, `press`, `check`, `uncheck`, `selectOption`, `setInputFiles(files)`, `textContent`, `innerText`, `innerHTML`, `inputValue`, `getAttribute`, `isVisible`, `isHidden`, `isEnabled`, `isChecked`, `count`, `all`, `first`, `last`, `nth`, `boundingBox`, `evaluate(fn)`, `screenshot({ path, margin })`, `waitFor({ state, timeout })`, `scrollIntoViewIfNeeded`, and `locator`, `getByRole`, `getByLabel`, `getByText`, `getByPlaceholder` and `getByTestId` to search inside the element (`pg.locator("#cart").getByRole("button", { name: "Remove" })`).

Before clicking, apart checks that the element is what sits under the click point. If something covers it (an overlay, a collapsed section, a cookie banner), it waits up to the timeout and then fails with an error naming what is in the way, instead of clicking the wrong thing. `click({ force: true })` skips the check.

**FrameLocator**

`locator`, `getByRole`, `getByLabel`, `getByText`, `getByPlaceholder`, `getByTestId`, `frameLocator` (for a frame inside a frame), `first`, `last`, `nth`.

Relative paths given to `screenshot`, `pdf`, `setInputFiles` and `fs` resolve inside the run directory (`pwd`). Nothing a script does can read or write outside it.

### Frames

Snapshots include the content of iframes, same-site and cross-site, nested up to four deep and up to 20 frames per snapshot. Elements inside a frame get refs with the frame's number in front, such as `f1e3`, and work like any other ref:

```
- button "Pay" [ref=e4]
- iframe "Card details":
  - textbox "Card number" [ref=f1e1]
  - textbox "Expiry" [ref=f1e2]
```

```js
await pg.locator("f1e1").fill("4242 4242 4242 4242");
const card = pg.frameLocator('iframe[title="Card details"]');
await card.getByLabel("Expiry").fill("12/30");
await card.getByRole("button", { name: "Save" }).click();
```

`getByRole`, `getByText` and the other `pg.` locators search the top page only, as in Playwright; use `frameLocator` or a frame ref to reach inside a frame.

### Dialogs

`alert`, `confirm`, `prompt` and `beforeunload` dialogs are dismissed automatically unless the script handles them (`beforeunload` is accepted, so pages can be left). To answer them:

```js
pg.on("dialog", async (dialog) => {
  console.log(dialog.type(), dialog.message());
  if (dialog.type() === "prompt") await dialog.accept("my answer");
  else await dialog.accept();
});
await pg.click("#delete");
```

A dialog has `type()`, `message()`, `defaultValue()`, `accept(promptText?)` and `dismiss()`. A dialog the handler leaves alone is dismissed when the handler returns. `waitForEvent("dialog")` only watches: it resolves once the dialog has been dismissed.

### Uploads

`setInputFiles` fills an `<input type="file">` with files from the run directory, or with files built in the script. Up to 50 MB per call.

```js
await fs.writeFile("report.csv", "name,total\nada,3\n");
await pg.setInputFiles("#attachment", "report.csv");
await pg.getByLabel("Photos").setInputFiles([{ name: "a.png", mimeType: "image/png", buffer: pngBytes }]);
```

### Downloads

Files a page downloads are saved to `downloads/` in the run directory.

```js
const [download] = await Promise.all([pg.waitForEvent("download"), pg.click("text=Export")]);
console.log(download.suggestedFilename(), await download.path());
await download.saveAs("export.csv");
```

A download has `url()`, `suggestedFilename()`, `path()` (resolves when it has finished), `saveAs(path)` and `failure()`. In headless runs the file goes straight to the run directory. In your Chrome, Chrome saves it as usual, to your downloads folder, and apart copies it into the run directory; if Chrome is set to ask where to save each file, you will see that question.

### Console

`consoleMessages()` returns what the page has logged since it loaded, as the DevTools console shows it: `console.*` calls from the page, its frames and its workers, plus Chrome's own entries such as failed loads, CSP violations and deprecation warnings. `pageErrors()` returns uncaught errors and unhandled rejections. To watch as it happens:

```js
pg.on("console", (msg) => console.log(msg.type(), msg.text(), msg.location().url));
pg.on("pageerror", (error) => console.log("page threw:", error.message));
await pg.click("text=Save");
```

A message has `type()` (`log`, `info`, `warning`, `error`, `debug`, `table`, …), `text()`, `args()` (plain values, one level deep; deeper objects show as their description, such as `"Array(3)"`), `location()` → `{ url, lineNumber, columnNumber }`, `source()` (`console` for `console.*` calls, otherwise Chrome's category: `network`, `security`, `violation`, …) and `timestamp()`. Live events only cover messages logged after the listener was added; use `consoleMessages()` for what came before.

### Network

Network events start when the script first listens for one and last until it lets go of the tab. Add the listener before the action, so the requests it causes are seen:

```js
const [response] = await Promise.all([
  pg.waitForResponse("**/api/search*"),
  pg.getByRole("button", { name: "Search" }).click(),
]);
console.log(response.status(), await response.json());
console.log(response.request().method(), response.request().postDataJSON());

pg.on("requestfailed", (req) => console.log("failed:", req.url(), req.failure().errorText));
pg.on("response", async (res) => {
  if (res.request().resourceType() === "fetch") console.log(res.status(), res.url(), (await res.allHeaders())["set-cookie"]);
});
```

- **Request:** `url()`, `method()`, `headers()`, `allHeaders()`, `headerValue(name)`, `postData()`, `postDataBuffer()`, `postDataJSON()` (JSON or form data), `resourceType()` (`document`, `fetch`, `xhr`, `script`, `image`, …), `isNavigationRequest()`, `frameId()`, `initiator()`, `redirectedFrom()`, `redirectedTo()`, `response()`, `failure()` → `{ errorText }`, `timing()`
- **Response:** `url()`, `status()`, `statusText()`, `ok()`, `headers()`, `allHeaders()`, `headerValue(name)`, `body()` → `Buffer`, `text()`, `json()`, `request()`, `mimeType()`, `protocol()`, `fromCache()`, `fromServiceWorker()`, `serverAddr()`, `securityDetails()`, `finished()`
- **WebSocket** (from the `"websocket"` event): `url()`, `isClosed()`, and `on`, `once`, `off` for `"framesent"` and `"framereceived"` (`{ opcode, payload }`, a string or a `Buffer` for binary frames), `"close"` and `"socketerror"`

`headers()` holds what the page asked for. `allHeaders()` adds what was actually sent and received on the wire, including `cookie` and `set-cookie`. Header names are lowercase. CORS preflight requests and `data:` URLs are not reported. Request payloads up to 10 MB are kept. Bodies are fetched from Chrome when the script asks for them, and Chrome drops them after a while or when the page navigates away, so read the bodies you need inside the handler or straight after `waitForResponse`.

## Security model

apart assumes the person, or agent, writing scripts is trusted, and that web pages are not.

- **Network.** Only loopback. The daemon binds `127.0.0.1:27170` for the extension and a Unix socket (mode 0600, in a 0700 directory) for the CLI. On Windows the CLI uses a named pipe instead (see below). Nothing is reachable from other machines.
- **Who can run scripts.** Only processes running as your user can send scripts to the daemon, because only they can open the socket. The extension link below has a weaker check.
- **Windows.** Named pipes are visible to every user on the machine, so the daemon picks a random pipe name each time it starts and writes it, with its process ID, to `~\.apart\daemon.pipe`, which only you can read. Windows gives other users read-only access to the pipe, which is not enough to send a script, and the daemon fails to start rather than share a pipe name someone else already created. The CLI ignores the file once the daemon that wrote it has exited.
- **The extension link.** With the [private connection](#private-connection) on, the browser starts apart's helper itself, and the helper reaches the daemon through the same private socket as the CLI, so another account, or a program that can only take the port, cannot pose as the daemon to that browser. A program running as you still can, by replacing files in `~/.apart`; site access is what limits that one. The rest of this point is about the port, which is the default. The daemon accepts the extension only when the WebSocket `Origin` is one of apart's extension IDs. Web pages cannot set that header, but the link can be faked by other local programs in both directions:
  - *A program posing as the extension.* A local program can send that header, take the extension's place, see which URLs scripts open and feed back fake results. It cannot reach your real tabs that way.
  - *A program posing as the daemon.* The extension connects to whatever answers on its port and does not check that it is apart. A local program that takes the port while the daemon is not running can list your open tabs and control them, including signed-in ones. Ports are shared by everyone on the computer, so the program could belong to another user account. On a computer you share with people you don't trust, turn the private connection on.
- **Site access.** The extension refuses [locked sites](#site-access), and any site missing from the allowed list if you set one, whatever the daemon asks. That holds against scripts, agents and a program posing as the daemon. It does not hold against a program running as you that changes the browser's own files or clicks in its windows.
- **Tabs.** Scripts drive only tabs they opened or were explicitly given with `attachBrowserTab`. The daemon enforces this, not the extension, so it does not hold against a program posing as the daemon. Opened tabs stay open when the script ends (closed with `keep-tabs` off); tabs a script is still using close when the daemon disconnects.
- **Profiles.** To name profiles, the daemon reads the browser's `Local State` file (profile names and which was used last) and the first kilobyte of cache entries in each profile folder, looking for the extension's own marker. It reads nothing else from your profiles, and keeps only names, folder paths and the browser's app path. It opens a browser only when a run asks for a profile that isn't connected.
- **Headless.** The headless browser uses its own profile, never yours, and is controlled over a pipe to the daemon, so no debugging port is opened. Cookies set during headless runs stay in `~/.apart/headless-profile` between runs; delete that folder to sign out of everything there.
- **Files.** Scripts see a filesystem view confined to their run directory. Paths are resolved through symlinks before the check.
- **The script sandbox is not a security boundary.** Scripts run in a `node:vm` context with no `require`, `process` or Node built-ins. That prevents accidents, not determined escapes. Do not run scripts you would not run with `node` yourself.
- **Console and network.** `allHeaders()` shows `Cookie`, `Set-Cookie` and `Authorization` values, including HttpOnly session cookies that page scripts cannot read. In your Chrome those are your signed-in sessions. Treat them like passwords: don't print or save them unless you need them.
- **Page content.** Anything a page returns (snapshot text, evaluate results, fetch bodies) is data from that site. Treat it as untrusted content, never as instructions.

## Limitations

- In your Chrome, apart cannot open or control `chrome://` pages, the Chrome Web Store or other extensions' pages: Chrome does not let extensions debug them. Headless runs can, so use `--headless` for those.
- In your Chrome, apart cannot control a tab while another extension has its own frame in the page, such as a password manager's autofill menu or Chrome's PDF viewer: Chrome blocks it. apart waits up to 15 seconds for the frame to close, so a menu that opens and closes doesn't end the run, then stops with an error naming the cause. For a menu that stays open, turn the extension off for that site or use `--headless`. For PDFs, set Chrome to download them (Settings › Privacy and security › Site settings › PDF documents) so they arrive as downloads.
- In your Chrome, Chrome shows an "apart started debugging this browser" bar while a script runs. Chrome shows it for every extension that uses the debugger, and only a Chrome launch flag hides it. Headless runs show nothing.
- Frames: snapshots go four frames deep and include up to 20 frames; deeper or extra frames are left out.
- Watching the console turns on Chrome's Runtime domain while a console listener exists or `consoleMessages()` is running. A few anti-bot scripts can tell that DevTools is open from that, so leave the console alone on sites that block automation. Network watching is not known to be visible to pages.
- Network and console watching cover the page, its frames and its dedicated workers, not service workers. A cross-site frame is watched from the moment apart attaches to it, so its first requests can be missed.
- `setOffline` is not applied to service workers, so requests a service worker makes itself may still reach the network while the tab is offline.
- On Windows, apart names a connected browser from the brand it reports, so a browser that reports itself as Chrome (Arc, for example) is named `chrome`; give it its own name in the extension's Settings. gstack's skills don't run on Windows, so `apart setup --gstack` does nothing there. Headless runs use Chrome, Chromium or, failing those, Edge.
- Uploads fill file inputs directly. A site that opens a file picker without a file input (some drag-and-drop widgets) cannot be given a file yet.

## Development

```bash
yarn install
yarn build          # dist/apart.js, dist/extension, dist/injected
yarn test           # unit tests
yarn test:e2e       # launches a headless Chrome with the extension (needs Chrome for Testing or Chrome)
yarn typecheck
```

## Privacy

apart has no servers, accounts or analytics, and nothing it handles leaves your computer. See [PRIVACY.md](PRIVACY.md).

## License

MIT

## Working on apart

```bash
git clone https://github.com/e6uka/apart.git
cd apart
./install.sh
```

This builds the checkout and links it as `~/.local/bin/apart`. Run from a checkout, apart uses `dist/extension` directly instead of copying it, so load that folder and `yarn watch` changes show up after a reload. `yarn test` runs the tests.

Releases go out from `main`: when a merge lands with a version in `package.json` that npm does not have yet, the Publish workflow tests it, stages `apart-browser` on npm with provenance and drafts a GitHub release named after the version. Nothing reaches users until a maintainer approves the staged version on npmjs.com with two-factor authentication (or `npm stage approve`). The Release workflow checks npm every 30 minutes and publishes the GitHub release once the version is live. The workflow can also be run by hand from the Actions tab. Bump the version in `package.json` and `src/extension/manifest.json` together.
