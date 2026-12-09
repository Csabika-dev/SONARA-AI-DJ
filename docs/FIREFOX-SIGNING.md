# Installing SONARA for YouTube Music in Firefox permanently

Release Firefox only keeps add-ons that Mozilla has signed. An unsigned build can only be loaded as a *temporary*
add-on (`about:debugging`), and Firefox removes it when it restarts.

Mozilla signs add-ons for free, even ones that are not published on the store. This is called an **unlisted** add-on:
Mozilla checks and signs it automatically, usually within a few minutes, and you get a `.xpi` file that installs like
any store add-on and stays installed. Nobody else sees it on addons.mozilla.org.

You do the account setup once. After that, each new version is one command, or it happens automatically when you push
a release tag.

> The add-on id is `sonara-ytm@sonara-ai-dj` (in `extension-ytm/manifest/firefox.json`). Older test builds used a
> different id, so the signed add-on is installed next to the temporary one, not over it. Remove the old temporary
> one in `about:debugging` (it is gone after a restart anyway).

---

## 1. Create a free addons.mozilla.org developer account

1. Open <https://addons.mozilla.org/developers/> and press **Register** or **Log in**. This uses a Mozilla account
   (email and password). It is free.
2. The first time you open the Developer Hub, read and accept the **Firefox Add-on Distribution Agreement**.
   Signing does not work until you have accepted it.

## 2. Generate API keys

1. Open <https://addons.mozilla.org/developers/addon/api/key/> (Developer Hub > **Tools** > **Manage API Keys**).
2. Press **Generate new credentials**. AMO may email you a confirmation code first.
3. You get two values:
   - **JWT issuer**, which looks like `user:12345678:123`. This is the *API key*.
   - **JWT secret**, a long hex string. This is the *API secret*. It is shown only once: copy it now.

Treat the secret like a password. Never commit it, paste it into an issue, or put it in a file in this repository.
If it leaks, press **Revoke and regenerate credentials** on the same page.

## 3a. Sign automatically on GitHub (recommended)

1. On GitHub, open the repository > **Settings** > **Secrets and variables** > **Actions** > **New repository secret**.
2. Add two secrets:

   | Name | Value |
   |---|---|
   | `AMO_JWT_ISSUER` | the JWT issuer (`user:...`) |
   | `AMO_JWT_SECRET` | the JWT secret |

3. Publish a release by pushing a version tag:
   ```sh
   git tag v0.2.0
   git push origin v0.2.0
   ```
   The **Firefox add-on** workflow (`.github/workflows/firefox-addon.yml`) builds the add-on, uses the tag as its
   version (`v0.2.0` becomes `0.2.0`), signs it, and attaches `sonara-ytm-firefox-0.2.0.xpi` to the GitHub Release
   of that tag. A pre-release tag such as `v1.0.0-beta.1` is not a valid add-on version, so the workflow uses
   `version` from `extension-ytm/manifest/base.json` instead.

You can also run it by hand: **Actions** > **Firefox add-on** > **Run workflow**. Enter an existing tag to attach the
file to that release, or leave the field empty to get the file as a workflow artifact only. With a tag, the workflow
always builds the source of that tag (not the branch picked under *Use workflow from*), so the signed file matches the
tagged release.

Without the two secrets the workflow still runs, but it attaches the **unsigned** zip
(`sonara-ytm-firefox-<version>-unsigned.zip`) with a note in the release text. Add the secrets and run the workflow
again by hand with the same tag: it signs the add-on, attaches the `.xpi`, removes the unsigned zip from the release
and replaces the Firefox note in the release text.

**Publishing on addons.mozilla.org (listed).** The same keys can submit the add-on to the public store listing. Set the
repository variable `AMO_CHANNEL` to `listed` (**Settings** > **Secrets and variables** > **Actions** > **Variables**),
or pick channel **listed** in a manual run. The workflow then runs `web-ext sign --channel=listed` with the listing
fields from `docs/store/amo-metadata.json`; the texts for the product page, the privacy policy and the reviewer notes
are in [docs/store/firefox-listing.md](store/firefox-listing.md). A listed version that is still in Mozilla's review
when the job stops waiting does not fail the release: it gets the unsigned zip and a note, and AMO publishes the
version after the review. AMO accepts every version number once across both channels, so switch channels with a new
version (tag).

## 3b. Or sign on your own computer

You need Node.js 22 or newer. In the project folder:

```sh
npm install
```

Put the two keys into the environment of the terminal you use. Type them in that terminal only; do not save them in
a file inside the project.

PowerShell (Windows):

```powershell
$env:WEB_EXT_API_KEY = "user:12345678:123"
$env:WEB_EXT_API_SECRET = "<your JWT secret>"
node extension-ytm/scripts/sign-firefox.mjs
```

macOS or Linux:

```sh
export WEB_EXT_API_KEY="user:12345678:123"
export WEB_EXT_API_SECRET="<your JWT secret>"
node extension-ytm/scripts/sign-firefox.mjs
```

The script makes a production build, uploads it to addons.mozilla.org as an unlisted add-on, waits for the signature
and saves:

```
extension-ytm/dist/signed/sonara-ytm-firefox-<version>.xpi     the signed add-on
extension-ytm/dist/signed/sonara-ytm-source-<version>.zip      the source code that was uploaded with it
```

The source archive is there because the build bundles and minifies the code. Mozilla's policy asks for the readable
source in that case. It holds the extension sources, the shared engine in `src/` and the build steps. In a git
checkout it takes only files that git tracks, so untracked local files (notes, scratch scripts, exported cookies,
certificates) are never uploaded. Without git it takes only source-type files (`.js`, `.mjs`, `.json`, `.html`,
`.css`, `.png`, `.svg`, `.md`). It never holds `dist/`, keys or `.env` files. The script prints every file in the
archive before the upload, so check that list.

Options:

| Option | What it does |
|---|---|
| `--version=0.2.1` | Signs this version instead of the one in `manifest/base.json`. |
| `--skip-build` | Signs the existing `extension-ytm/dist/firefox` as it is. |
| `--dry-run` | Builds and shows what it would send. Signs nothing and needs no keys. |
| `--no-source` | Does not upload the source archive. |
| `--timeout=<ms>` | How long to wait for AMO (default 15 minutes). |

The names `AMO_JWT_ISSUER` and `AMO_JWT_SECRET` work as well. The script never accepts the keys as command-line
arguments, so they do not end up in your shell history.

## 4. Install the signed add-on

1. Open Firefox 140 or newer (desktop).
2. Drag the `.xpi` file into a Firefox window. Or use **File** > **Open File...** (press Alt to show the menu bar) and
   pick the file. If you downloaded it from a GitHub Release, Firefox may offer to install it directly.
3. Firefox asks to add **SONARA for YouTube Music**: press **Add**.
4. On the SONARA welcome page, press **Grant access** (it asks for `music.youtube.com`, `www.youtube.com` and
   `www.youtube-nocookie.com`), then **Open YouTube Music**.

The add-on now survives restarts. To update it, install a newer signed `.xpi` the same way: Firefox replaces the old
version and keeps your settings and track analyses, because the add-on id stays the same.

## Every new version needs a new version number

AMO signs each version number only once. Before you sign a changed build, raise the version:

```sh
node extension-ytm/scripts/bump-version.mjs patch     # 0.2.0 -> 0.2.1 (or: minor, major, 0.3.0)
```

This changes `version` in `extension-ytm/manifest/base.json`, which both Chrome and Firefox use. With the GitHub
workflow, the tag sets the version, so push a new tag (`v0.2.1`) for each release instead. Do not sign the same
version both locally and on GitHub: the second one is refused.

## Troubleshooting

| Message | What to do |
|---|---|
| `No AMO API credentials` | Set `WEB_EXT_API_KEY` and `WEB_EXT_API_SECRET` in the same terminal (step 3b). |
| `401`, `Unauthorized` or `JWT` errors | The issuer or secret is wrong, or was revoked. Generate new credentials. Also check that your computer clock is right: the keys are time-limited tokens. |
| `Version ... already exists` | That version was already signed. Bump it (see above) or push a newer tag. |
| The add-on id is taken or belongs to another account | Someone else owns `sonara-ytm@sonara-ai-dj` on AMO, for example in a fork. Change `browser_specific_settings.gecko.id` in `extension-ytm/manifest/firefox.json` to an id of your own (format `name@something`, letters, digits, `.`, `-`, `_`). |
| `data_collection_permissions` errors | AMO requires this key for new add-ons. SONARA declares `"required": ["none"]` in `manifest/firefox.json`, because it sends no data anywhere except YouTube and, if you turn it on, your own local AI on 127.0.0.1. Keep the key in every version. |
| Signing timed out (`timeout exceeded`) | AMO is slow or the upload went to manual review. The version now exists on AMO, so do **not** run the same command again for the same version: AMO refuses a second upload of it. When AMO has approved it, open the version page in the Developer Hub (the edit URL web-ext printed, or <https://addons.mozilla.org/developers/addons>) and download the signed `.xpi` there. Next time you can wait longer with `--timeout=<ms>`. |
| Firefox says the add-on is corrupt or could not be verified | You installed the unsigned zip, or a file from another build. Install the `.xpi` from `dist/signed/` or the GitHub Release. |
| Firefox for Android | The manifest allows Firefox for Android 142 or newer, but this guide covers desktop Firefox. Android cannot install a `.xpi` file by dragging it. |

## Why these manifest settings

- `browser_specific_settings.gecko.id` is fixed, so every signed version updates the same add-on and keeps its
  storage.
- `strict_min_version` is `140.0`: the add-on needs MAIN-world content scripts (Firefox 128+), and Firefox 140 is the
  first release that knows `data_collection_permissions`, which AMO requires for new add-ons.
- `data_collection_permissions` is `{"required": ["none"]}`: SONARA collects and transmits no personal data.
