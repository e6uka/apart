# Privacy policy

_Last updated: 22 December 2026_

This policy covers the apart Chrome extension and the apart command line tool. Both run entirely on your computer.

## The short version

apart has no servers, no accounts, no analytics and no tracking. Nothing it handles is sent to the developer or to anyone else. The only request it makes on its own is a daily check of the public npm registry for a newer version, described below.

## What the extension does

The extension connects to the apart daemon, a program you install and run on the same computer, at `ws://127.0.0.1:27170` (or the port you choose). If you turn on the private connection in Settings, the browser starts apart's helper on your computer and the extension talks to that instead of the port. It connects to nothing else. When a script you run in your terminal asks it to, the extension opens tabs, controls them through Chrome's `chrome.debugger` API and passes the results (page text, screenshots, the outcome of each command) back to the daemon on your computer.

The extension only controls tabs that a script opened, in the "apart" tab group, or a tab you explicitly handed to a script. When the script ends, the tabs it opened stay in that group for the next run to reuse, or close if you turn that off in Settings.

When a script downloads a file, Chrome saves it as usual and the extension tells the daemon where, so the file can be copied into that run's folder. The extension only looks at downloads that finish while a script is running, and keeps what it saw in memory for two minutes.

Some sites, such as webmail and banks, are locked until you allow them from the extension's popup. The extension does not pass the content, title or network traffic of a locked site to the daemon. It reads the address of the tab you are looking at when you open the popup, to offer to allow that site, and does not store it.

## What is stored, and where

In this browser's extension storage (`chrome.storage.local`):

- The last 200 runs: when each ran, how long it took, whether it worked, any error message, how many tabs it opened, and the addresses of the pages it visited, with query strings and anything after `#` removed.
- Your site access lists: the sites scripts may not use without asking, and the sites they are limited to if you set that.
- Your port setting, your default browser, the current connection status, the version of the daemon it is connected to, and the newest version the daemon found on npm.

Until the browser closes (`chrome.storage.session`): the locked sites you allowed and when that ends, the last locked site a script asked for, and which tabs apart opened.

On your computer, the apart command line tool keeps:

- A log at `~/.apart/logs/daemon.log`.
- A folder for each of the last 50 runs under `~/.apart/runs/`, holding any files the script wrote there, such as screenshots.
- The same run history as the extension, in `~/.apart/history.json`, so headless runs can show in the extension later.
- After `apart setup`, the private connection's helper in `~/.apart/native-host/`, and a small file (on Windows, a registry entry) that tells each browser where it is.
- Your default browser and tab setting, in `~/.apart/config.json`.
- When it last checked for a new version, what it found, and when it last told you, in `~/.apart/update-check.json`.
- If you use headless runs, a separate Chrome profile in `~/.apart/headless-profile/`. Like any Chrome profile, it keeps cookies and cache from the sites headless runs visit. It is never your own profile.

None of this leaves your computer. Clearing the run history from the extension's Settings page clears both copies. You can delete `~/.apart` at any time.

## Update checks

Once a day, the apart daemon asks the public npm registry (`https://registry.npmjs.org/apart-browser/latest`) which version is newest, so it can tell you when an update is out. The request carries no information about you, your browsing or your scripts; npm sees your IP address, as with any web request. apart never installs an update on its own: `apart update` does that when you run it. Set `APART_NO_UPDATE_CHECK=1` to turn the check off. It is also off when the `CI` environment variable is set.

## Your cookies and signed-in sessions

Tabs apart opens in your Chrome use your normal Chrome profile, so websites see you as signed in, exactly as if you had opened the page yourself. Headless runs use the separate profile above and start signed out. apart does not read, copy or export your cookies or passwords on its own. Scripts can read what is shown on the pages they open, and a script that navigates a tab or watches its network traffic can see the headers of those requests, including `Cookie`, `Set-Cookie` and `Authorization`. All of it goes only to the script running on your computer.

## Sharing and selling

apart does not sell, share or transfer any data. It does not use data for advertising, credit decisions or any purpose other than running the scripts you start.

## Changes

Changes to this policy are recorded in this file's history at <https://github.com/e6uka/apart/commits/main/PRIVACY.md>.

## Contact

Questions: open an issue at <https://github.com/e6uka/apart/issues>.
