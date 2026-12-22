# Chrome Web Store submission

Everything the developer dashboard asks for, ready to paste. The store shows the description as plain text, so it uses no Markdown. Upload `dist/store/apart-extension-<version>.zip`, built with `yarn package:store`.

## Store listing

**Name:** apart

**Summary (132 characters max):**

> Use your signed-in Chrome from terminal scripts and agents. Needs the apart CLI: npm install -g apart-browser, then apart setup.

**Category:** Developer Tools

**Language:** English

**Description:**

> Before you start: this extension needs the free, open source apart command line tool, and does nothing without it. After adding the extension, open a terminal and run:
>
> 1. npm install -g apart-browser
> 2. apart setup
> 3. apart doctor
>
> You need Node.js 22 or newer (https://nodejs.org) and macOS or Linux. apart setup picks your default browser and connects it; apart doctor checks everything and says what to fix.
>
> apart lets scripts and coding agents in your terminal use your real Chrome: the one you are already signed in to.
>
> Once the command line tool is installed, you run a Playwright-style script with apart repl. This extension receives those commands from apart on your computer, opens tabs in a pink "apart" tab group, works in them and reports back: what the page says, what changed, screenshots and PDFs. Scripts can fill forms, reach inside embedded frames, answer dialogs, upload files and save downloads. When the script ends, its tabs stay open for the next run to reuse, or close if you turn that off in Settings.
>
> apart can also run scripts in a hidden headless Chrome of its own. You choose which one runs by default, and every run from both shows up in this extension's activity log.
>
> What you get in the browser:
> • A toolbar popup that shows whether your terminal can reach Chrome, with the command to run when it cannot.
> • An activity log of every run, the pages it opened, whether it ran in your Chrome or headless, and any error, with search and filters.
> • Site access you control: webmail, banks, cloud consoles and similar sites stay locked to scripts until you click Allow for 1 hour, and you can limit scripts to a list of sites.
> • A settings page with the connection details, the default browser and a setup checklist.
>
> What it will not do:
> • It never talks to any server. It only connects to apart on your own computer (127.0.0.1).
> • It only touches tabs a script opened, or a tab you hand to a script on purpose.
> • It does not read or export your cookies or passwords on its own. A script you run can see the request headers, cookies included, of the pages it opens and the tab traffic it watches, and they stay on your computer.
> • It only looks at downloads that finish while a script is running.
>
> Chrome shows "apart started debugging this browser" while a script runs. That is Chrome's standard notice for extensions that use the debugger.
>
> Install guide and script reference: https://github.com/e6uka/apart

**Graphics** (all in `design/store/`):

| Asset | File |
| --- | --- |
| Store icon, 128×128 | `icon-128.png` |
| Small promo tile, 440×280 | `promo-tile-440x280.png` |
| Screenshots, 1280×800 | `screenshot-1-popup.png` to `screenshot-5-activity-dark.png` |

**Homepage URL:** https://github.com/e6uka/apart

**Support URL:** https://github.com/e6uka/apart/issues

## Privacy practices tab

**Single purpose:**

> apart lets the apart command line tool, running on the user's own computer, open and control browser tabs on the user's behalf, so scripts and terminal agents the user runs can read and act on web pages in the user's signed-in browser.

**Permission justifications:**

| Permission | Justification |
| --- | --- |
| `debugger` | The extension's core function. apart's scripts click, type, read page content and take screenshots in tabs, which needs the Chrome DevTools Protocol. It attaches only to tabs the user's script opened or the user explicitly handed to a script, and detaches when the script ends. |
| `tabs` | To open tabs for a script, close them when it ends, list open tabs when a script asks to work in one the user chooses, and check each tab's address against the sites the user has locked. |
| `tabGroups` | To put tabs apart opens in a labelled "apart" group, so the user can tell them apart from their own tabs. |
| `alarms` | To reconnect to the apart program on the user's computer after Chrome suspends the service worker. |
| `storage` | To keep the user's port setting, site access lists and the local history of recent runs shown in the activity log. |
| `nativeMessaging` (optional) | Asked for only when the user turns on "Use the private connection" in Settings. The browser then starts the apart program on the user's computer directly, instead of the extension connecting to a local port that another program could take. |
| `downloads` | When a script the user runs downloads a file, to find where Chrome saved it so the apart program on the user's computer can copy it into that run's folder. Only downloads that finish while a script is running are looked at, and nothing is sent anywhere else. |

**Remote code:**

> No, I am not using remote code. All extension code is in the package. The extension relays Chrome DevTools Protocol commands sent by the apart program the user runs on their own computer (over 127.0.0.1); it does not download or run code from any server.

**Data usage.** Tick these, because the extension handles them, even though nothing leaves the device:

- **Website content:** page text and screenshots are passed to the apart program on the user's computer, for the script the user ran.
- **Authentication information:** when a script navigates a tab or watches its network traffic, the cookie and authorization headers of those requests are passed to the apart program on the user's computer, for that script.
- **Web history:** the activity log keeps the addresses of pages each run visited, without query strings or fragments, in local extension storage.

Downloaded files a script triggers stay on the user's computer: Chrome saves them as usual, and the extension tells the apart program where, so it can copy them into that run's folder. That is covered by Website content.

Then tick all three certifications: not sold to third parties, not used for purposes unrelated to the single purpose, not used for creditworthiness or lending.

**Privacy policy URL:** https://github.com/e6uka/apart/blob/main/PRIVACY.md

## Distribution

- **Visibility:** Public, or Unlisted if you only want people with the link to find it.
- **Regions:** All.
- **Price:** Free.

## What to expect in review

- `debugger` triggers a manual, in-depth review. Expect several days, sometimes a few weeks. `downloads` is a second sensitive permission; the justification above explains why it is needed.
- Reviewers may ask how to test it. Answer in the "Notes for reviewer" field:

  > The extension does nothing on its own; it needs the open source apart command line tool. To test: install Node.js 22, run `npm install -g apart-browser && apart setup --browser chrome && apart doctor`, then `apart repl --chrome 'const pg = await openTab("https://example.com"); console.log(await pg.title()); await closeTab(pg);'`. A tab opens in a pink "apart" group, the title prints in the terminal, and the run appears in the extension's Activity page. To check the downloads permission: `apart repl --chrome 'const pg = await openTab("https://example.com"); await pg.evaluate(() => { const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob(["hello"])); a.download = "hello.txt"; a.id = "dl"; a.textContent = "Download"; document.body.append(a); }); const [d] = await Promise.all([pg.waitForEvent("download"), pg.click("#dl")]); console.log(await d.path()); await closeTab(pg);'`. Chrome saves hello.txt to the downloads folder and the terminal prints the copy in the run folder.

## Live on the store

The extension is live at https://chromewebstore.google.com/detail/apart/aejkpibmfgojapfgoplgnokmblmacgpe (ID `aejkpibmfgojapfgoplgnokmblmacgpe`, in `STORE_EXTENSION_IDS` in `src/shared/protocol.ts`). The npm package no longer ships the extension; `apart setup` and `apart doctor` point to the store, and only a source checkout offers Load unpacked.

The store updates the extension on its own and review can take days, so the extension and the CLI will not always match. `apart doctor` treats a store extension that is behind the CLI as "update on its way", and one ahead of the CLI as "run `apart update`". Keep the CLI and the extension talking across one version of difference: do not change `PROTOCOL_VERSION` in a way that breaks a store extension still waiting for review.

**Every release**

- [ ] Bump the version in `package.json` and `src/extension/manifest.json` together, in its own "Bump version" commit.
- [ ] Merge to `main`. The Publish workflow uploads the new extension and submits it for review (see Automatic uploads). After approval it waits as staged: click Publish in the developer dashboard, alongside approving the npm release.
- [ ] Update the store listing and screenshots in `design/store/` when the popup, Activity or Settings pages change.

## Automatic uploads

The `chrome-web-store` job in `.github/workflows/publish.yml` runs on every merge to `main`. When the version in `src/extension/manifest.json` is newer than any the store has, it builds `yarn package:store`, uploads the zip through the Chrome Web Store API (v2) and submits it with `STAGED_PUBLISH`: after review the version waits until you click Publish in the developer dashboard. It stops with an error if an earlier version is still in review or staged, so publish or cancel that first. `scripts/chrome-web-store.mjs` does the upload.

It signs in to Google without a stored key, through workload identity federation, and stays off until these repository variables are set (Settings, Secrets and variables, Actions, Variables): `CWS_PUBLISHER_ID`, `GCP_WORKLOAD_IDENTITY_PROVIDER` and `GCP_SERVICE_ACCOUNT`. `CWS_EXTENSION_ID` defaults to `aejkpibmfgojapfgoplgnokmblmacgpe`.

**One-time setup**, in Google Cloud Shell or anywhere with `gcloud`:

```bash
PROJECT_ID=your-project-id
gcloud services enable chromewebstore.googleapis.com iamcredentials.googleapis.com sts.googleapis.com --project "$PROJECT_ID"
gcloud iam service-accounts create apart-cws --project "$PROJECT_ID" --display-name "apart Chrome Web Store"
gcloud iam workload-identity-pools create github --project "$PROJECT_ID" --location global --display-name "GitHub"
gcloud iam workload-identity-pools providers create-oidc apart --project "$PROJECT_ID" --location global \
  --workload-identity-pool github --issuer-uri "https://token.actions.githubusercontent.com" \
  --attribute-mapping "google.subject=assertion.sub,attribute.repository=assertion.repository,attribute.ref=assertion.ref" \
  --attribute-condition "assertion.repository == 'e6uka/apart' && assertion.ref == 'refs/heads/main'"
PROJECT_NUMBER=$(gcloud projects describe "$PROJECT_ID" --format 'value(projectNumber)')
gcloud iam service-accounts add-iam-policy-binding "apart-cws@$PROJECT_ID.iam.gserviceaccount.com" --project "$PROJECT_ID" \
  --role roles/iam.workloadIdentityUser \
  --member "principalSet://iam.googleapis.com/projects/$PROJECT_NUMBER/locations/global/workloadIdentityPools/github/attribute.repository/e6uka/apart"
```

Then:

1. In the Chrome Web Store developer dashboard, open Account and add `apart-cws@<project-id>.iam.gserviceaccount.com` as the service account. Copy the publisher ID from the same page.
2. Set the repository variables:

   ```bash
   gh variable set CWS_PUBLISHER_ID --repo e6uka/apart --body "<publisher-id>"
   gh variable set GCP_SERVICE_ACCOUNT --repo e6uka/apart --body "apart-cws@<project-id>.iam.gserviceaccount.com"
   gh variable set GCP_WORKLOAD_IDENTITY_PROVIDER --repo e6uka/apart --body "projects/<project-number>/locations/global/workloadIdentityPools/github/providers/apart"
   ```

Only workflow runs from `main` of `e6uka/apart` can get a token, and the token can only reach the Chrome Web Store API.

