# Pruze

Pruze is a self-hosted reader for RSS, Atom, public websites and newsletters for one trusted library. The server stores feeds, articles and reading state in SQLite. Read and save stories in the web reader, or use the iPhone, iPad and Android clients for offline reading, notes, filtering and sync.

## Start locally

Use Node.js 24 and npm from the repository root.

```sh
npm ci
npm test
npm start
```

Open [Pruze on this computer](http://127.0.0.1:4173). The library starts empty. Choose **Import OPML** to add subscriptions or use the mobile app to follow a feed. Import merges memberships and starts fetching feeds. Only import sources you trust. By default, feed discovery, refresh and full-text extraction block loopback and private network addresses. Reading articles can also load images from publishers.

**Follow website** previews a public page, JSON Feed or sitemap. Select a page area to follow links, or choose **Monitor selected text** to turn changes into articles. After repeated failures, use **Repair** to select a new area. On narrow screens, **Back to list** closes the article reader.

**Newsletter inbox** creates revocable local test addresses. Copy the address when it appears. Delivery is synthetic only. There is no SMTP listener. Send decoded JSON to `POST /api/newsletters/deliver` with `address`, `from`, `date`, `subject`, `html` and an optional `messageId`.

**Export OPML** saves RSS and Atom subscriptions and their folder memberships. It omits websites, monitors and newsletters. Import skips reserved `.invalid` hosts and returns their count in `skippedSynthetic`. The export excludes article content, notes and reading state. For a full backup, stop the server and copy its database to a private location outside this repository.

## Configuration

Set environment variables in the launching process. No configuration file or account is required.

| Variable | Default | Purpose |
| --- | --- | --- |
| HOST | 127.0.0.1 | Listening interface |
| PORT | 4173 | HTTP port |
| PRUZE_DB | data/pruze.db | Private SQLite path |
| PRUZE_TOKEN | unset | Shared access token, required beyond loopback |
| FEEDLY_IMPORT_OPML | unset | Explicit OPML path for an empty database. Takes precedence over the older PRUZE_IMPORT setting. |
| ALLOWED_PRIVATE_HOSTS | unset | Comma-separated exact hostnames or IPs for private feed discovery and refresh only. Omit ports and schemes. Replaces the old all-host PRUZE_ALLOW_PRIVATE_FEEDS switch. |
| REFRESH_MINUTES | 30 | Background interval in minutes. Zero disables scheduled refresh. Opening the web reader or importing can still fetch feeds. |

For a disposable example, run `PRUZE_DB=:memory: FEEDLY_IMPORT_OPML=fixtures/library.xml REFRESH_MINUTES=0 npm start`. The two synthetic feeds use reserved domains and will never supply articles. Stop the process to discard this library. Tests supply article content locally.

For phone access, use a trusted private network, HTTPS and a long random token. Enter the server URL and token separately on each device. The web reader accepts `/?token=URL_ENCODED_TOKEN`, sets a cookie and redirects to the home page. Query strings may appear in logs and browser history. Keep the URL private and exclude query strings from proxy logs. Everyone with the token has full library access. Avoid exposing the server publicly.

`GET /api/version` returns `commit` and `builtAt` from an optional local `build-meta.json`. Without it the server reports `PRUZE_BUILD_SHA` or `dev` and a null build time. Use the same bearer token or session cookie as other API requests.

## Verification

Run `npm run lint` for TypeScript and type-aware ESLint, then `npm test`. For browser tests, install Python Playwright in a virtual environment and run the suite from the repository root.

```sh
python3 -m pip install playwright
python3 -m playwright install chromium
npm run test:browser
```

The suite uses a temporary loopback server and an in-memory database at 1366, 820 and 390 pixels. Set `CHROMIUM_PATH` to select an installed browser.

## Mobile development

- **iPhone and iPad** — Open `ios/Pruze.xcodeproj` in Xcode 16 or newer. Select the Pruze scheme and an iOS 18 or newer simulator. Add the launch argument `-demo` in Debug for sample content. For your own device, set `APP_BUNDLE_ID` and `DEVELOPMENT_TEAM` in ignored `ios/Config/Local.xcconfig`. Run `swift test --package-path ios/FeedCore` with Swift 6 and use Product → Test in Xcode for UI tests.
- **Android** — Use JDK 17, Android SDK 35 and installed Gradle 8.11.1. Set `ANDROID_HOME` to your SDK. Run `npm run build` at the root, then `cd android` and run `PRUZE_CONTRACT=1 gradle testDebugUnitTest assembleDebug`. The contract test starts a temporary loopback server with an in-memory library. The debug APK is under `app/build/outputs/apk/debug/`. Android 8 or newer is required. For a local emulator, use `http://10.0.2.2:4173` when the host server is reachable there.

Both apps use placeholder identifiers. Choose unique identifiers and your own signing configuration before distributing builds. Keep local configuration, exports and signing material out of Git.

## Attribution and licensing

Article extraction uses Mozilla Readability. Other dependencies include jsdom and ipaddr.js on the server, and AndroidX, Kotlin, OkHttp, Coil and jsoup on Android. See the npm lockfile and Android build file for dependencies. Their respective licenses and notices apply. Preserve those notices with redistributed dependencies.

This repository is private. No project license has been selected.
