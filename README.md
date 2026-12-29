# Pruze

Pruze is a self-hosted RSS and Atom reader for one trusted library. The server stores feeds, articles and reading state in SQLite. Read and save stories in the web reader, or use the iPhone, iPad and Android clients for offline reading, notes, filtering and sync.

## Start locally

Use Node.js 24 and npm from the repository root.

```sh
npm ci
npm test
npm start
```

Open [Pruze on this computer](http://127.0.0.1:4173). The library starts empty. Choose **Import OPML** to add subscriptions or use the mobile app to follow a feed. Import merges memberships and starts fetching feeds. Only import sources you trust. By default, feed discovery, refresh and full-text extraction block loopback and private network addresses (set `PRUZE_ALLOW_PRIVATE_FEEDS=1` only if you intentionally subscribe to local-network feeds). Reading articles can also load images from publishers.

**Export OPML** saves subscriptions and folders. It excludes article content, notes and reading state. For a full backup, stop the server and copy its database to a private location outside this repository.

## Configuration

Set environment variables in the launching process. No configuration file or account is required.

| Variable | Default | Purpose |
| --- | --- | --- |
| HOST | 127.0.0.1 | Listening interface |
| PORT | 4173 | HTTP port |
| PRUZE_DB | data/pruze.db | Private SQLite path |
| PRUZE_TOKEN | unset | Shared access token, required beyond loopback |
| PRUZE_IMPORT | unset | OPML path read at startup only when the subscription list is empty |
| PRUZE_ALLOW_PRIVATE_FEEDS | unset | Set to `1` to allow feed discovery and refresh to contact loopback or private network addresses |
| REFRESH_MINUTES | 30 | Background interval in minutes. Zero disables scheduled refresh. Opening the web reader or importing can still fetch feeds. |

For a disposable example, run `PRUZE_DB=:memory: PRUZE_IMPORT=fixtures/library.xml REFRESH_MINUTES=0 npm start`. The two synthetic feeds use reserved domains and will never supply articles. Stop the process to discard this library. Tests supply article content locally.

For phone access, use a trusted private network, HTTPS and a long random token. Enter the server URL and token separately on each device. The web reader accepts `/?token=URL_ENCODED_TOKEN`, sets a cookie and redirects to the home page. Query strings may appear in logs and browser history. Keep the URL private and exclude query strings from proxy logs. Everyone with the token has full library access. Avoid exposing the server publicly.

## Mobile development

- **iPhone and iPad** — Open `ios/Pruze.xcodeproj` in Xcode 16 or newer. Select the Pruze scheme and an iOS 18 or newer simulator. Add the launch argument `-demo` in Debug for sample content. For your own device, set `APP_BUNDLE_ID` and `DEVELOPMENT_TEAM` in ignored `ios/Config/Local.xcconfig`. Run `swift test --package-path ios/FeedCore` with Swift 6 and use Product → Test in Xcode for UI tests.
- **Android** — Use JDK 17, Android SDK 35 and installed Gradle 8.11.1. Set `ANDROID_HOME` to your SDK. Run `npm run build` at the root, then `cd android` and run `PRUZE_CONTRACT=1 gradle testDebugUnitTest assembleDebug`. The contract test starts a temporary loopback server with an in-memory library. The debug APK is under `app/build/outputs/apk/debug/`. Android 8 or newer is required. For a local emulator, use `http://10.0.2.2:4173` when the host server is reachable there.

Both apps use placeholder identifiers. Choose unique identifiers and your own signing configuration before distributing builds. Keep local configuration, exports and signing material out of Git.

## Attribution and licensing

Article extraction uses Mozilla Readability. Other dependencies include jsdom and ipaddr.js on the server, and AndroidX, Kotlin, OkHttp, Coil and jsoup on Android. See the npm lockfile and Android build file for dependencies. Their respective licenses and notices apply. Preserve those notices with redistributed dependencies.

This repository is private. No project license has been selected.
