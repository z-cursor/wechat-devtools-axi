# wechat-devtools-axi

AXI-shaped CLI for WeChat Mini Program DevTools. The command surface, output contract, bridge, refs, and skill generation are real. Two drivers ship: `mock` (in-memory, no IDE) and `automator` (real `miniprogram-automator` + DevTools).

## Quick start

```powershell
npm install
npm run build
npm run build:skill
```

Real project (WeChat DevTools must be installed and logged in):

```powershell
node dist\bin\wx-axi.js open C:\code\my-miniapp
node dist\bin\wx-axi.js tap "@g1:r3"
node dist\bin\wx-axi.js console --errors
node dist\bin\wx-axi.js network --grep cart --body
node dist\bin\wx-axi.js stop
```

No IDE available? Add `--mock` to `open`:

```powershell
node dist\bin\wx-axi.js open C:\code\my-miniapp --mock
```

In PowerShell, quote refs (`"@g1:r3"`): an unquoted `@` is parsed as splatting.

If `cli.bat` is not in a standard location, set `WX_AXI_CLI` to its full path. On macOS the default is `/Applications/wechatwebdevtools.app/Contents/MacOS/cli`.

No arguments shows a live home view:

```powershell
node dist\bin\wx-axi.js
```

## Architecture

```
wx-axi (CLI)
  │  HTTP 127.0.0.1:9421
  ▼
bridge (detached, ~/.wechat-devtools-axi/bridge.json)
  │
  ▼
Driver
  ├── mock       in-memory pages, refs, console, network
  └── automator  miniprogram-automator + wx.request capture
        │
        └── cdp  Electron CDP (network bodies, renderer errors)
```

The bridge exists for the same reason as in `chrome-devtools-axi`: an automator session and its page state must survive across CLI invocations. Every command is a short-lived process; the session is not.

## Command surface

| Command | What it does |
|---|---|
| `open <project> [--mock] [--cdp-port <n>] [--cdp-restart] [--no-cdp]` | open or reuse a project, compile, snapshot |
| `attach [--port <n>] [--cdp-port <n>] [--cdp-restart] [--no-cdp]` | attach to a running automator session |
| `snapshot [--full]` | page elements with `@gN:rN` refs |
| `tap <@ref>` | tap a node |
| `fill <@ref> <text> [--submit]` | fill and optionally submit |
| `assert <text> [--min <n>]` | content assertion |
| `console [--errors]` | console records |
| `network [--grep <s>] [--body]` | network records |
| `compile` | compile and invalidate refs |
| `pages`, `back`, `shot [path]` | navigation and screenshot |
| `status`, `start`, `stop` | session lifecycle |
| `setup hooks` | agent integration guidance |

## Output contract

- TOON-ish tables: `network[3]{id,method,url,status,ms}:`
- explicit empty states: `console: 0 results`
- every response ends with `help[n]:` next-step hints
- snapshots truncate at 16k chars unless `--full`
- structured errors on stdout, exit `1`; unknown flags exit `2`
- refs carry a generation: `@g1:r3`; a stale ref fails with `STALE_REF`

## Ref lifecycle

```
open      -> snapshot gen 1
tap @g1:r3 -> action, snapshot gen 2
tap @g1:r3 -> STALE_REF (correct: the tree changed)
snapshot  -> gen 3, fresh refs
```

This is the one rule that keeps an agent from clicking the wrong element after a re-render.

## Real driver

`src/driver/automator.ts` implements the driver in three layers:

1. **lifecycle** — `automator.launch({ cliPath, projectPath, port, trustProject: true })`, which runs `cli.bat auto --project <p> --auto-port <port> --trust-project`. A free port is chosen up front so `status` can report it.
2. **page control** — `currentPage()` / `pageStack()`, then `page.$$('*')` for the snapshot and `element.tap()` / `element.input()` for actions. Refs are a per-generation `Map<rN, Element>`, so a stale ref cannot hit a re-rendered node.
3. **evidence** — console comes from the automator `console` / `exception` events; network comes from a `wx.request` wrapper injected into the AppService with `evaluate()`, which preserves the app's callbacks and records status/body/ms. Capture starts when the bridge connects, so startup logs and requests emitted before that are not replayed.

Snapshot notes:

- `page.$$('*')` is tried first (document order); comma and per-tag sweeps are fallbacks for builds that reject `*`.
- The snapshot is **flat** (`depth: 0`): the automator API exposes WXML strings but no parent/child query. Container `view`s whose text is fully covered by a child are dropped to keep the output compact.
- Custom-component internals are included when the build exposes them; otherwise they are reachable only through the host element.
- Page titles come from the page's `.json` (`navigationBarTitleText`), then `app.json`'s window title, then the route.

`compile` probes `Tool.recompile`; when the build does not expose it, it reloads the current page and reports that in `note` — DevTools' file watcher performs the actual compile.

Attach to an already-running automator session with `wx-axi attach --port 9420` or `WX_AXI_WS=ws://127.0.0.1:9420`.

## Page-channel robustness

WeChat DevTools serves `App.*` and `Page.*` over one automation socket, but a `Page.*` request issued before the app leaves its splash/launch page can wedge the IDE's page channel for the rest of the IDE session: `App.*` keeps answering while every `Page.*` call returns `timeout waiting for automator response`. `wx-axi` treats that as a recoverable state:

- `open` and `attach` wait on the App channel until the active route has been stable for ~750ms and no longer matches the splash pattern before the first snapshot. The default pattern is `(?:^|\/)(?:launch|splash|welcome|startup|loading)(?:[./]|$)`. Override it with `WX_AXI_SPLASH_PATTERN` (JavaScript regex source) and cap the wait with `WX_AXI_SPLASH_WAIT_MS` (default 20000).
- Selector and element calls are bounded by `WX_AXI_QUERY_TIMEOUT_MS` (default 8000). A timeout surfaces as `PAGE_UNRESPONSIVE` instead of sweeping every fallback selector for minutes.
- Read commands (`snapshot`, `assert`, `shot`, `compile`) recover from `PAGE_UNRESPONSIVE` by quitting and relaunching DevTools, reopening the project, and retrying once. `tap`, `fill`, and `back` recover the session too but report `ACTION_LOST` instead of replaying the action, because it may already have landed on the page the restart discarded.
- A successful `open` that needed the restart carries a `note:` line. Set `WX_AXI_NO_AUTO_RESTART=1` to disable automatic restarts entirely.
- Discovery also recognises `subPackages`/`subpackages` routes from `app.json`, so an IDE parked on a sub-package page is adopted instead of triggering a second IDE launch.
- After a tap, the returned snapshot follows a late navigation (`settleSnapshot`), so the refs belong to the page the action landed on.

## CDP capture

`src/driver/cdp.ts` attaches to the DevTools Electron targets and turns on `Network`, `Runtime` and `Log`. It runs by default for real sessions and is the only source of **response bodies** and **renderer exceptions** — the app-layer `wx.request` wrapper records status and timing but cannot read the response body.

What it attaches to: `__pageframe__` webviews, `appservice`, workers, and `Webview: pages/*` targets. The IDE's own renderer, the bundled devtools frontend and `devtools://` pages are skipped. Only `XHR` / `Fetch` / `Document` requests and non-asset HTTP URLs are captured; text-like bodies are read with `Network.getResponseBody` (8 KB cap). Console output from CDP is filtered to `warn` / `error` because the app service already forwards `log` / `info`.

Flags and environment:

| Flag | Meaning |
|---|---|
| `--cdp-port <n>` | preferred debugging port (default `9222`, or `WX_AXI_CDP_PORT`) |
| `--cdp-restart` | quit and relaunch DevTools so it opens the port |
| `--no-cdp` | disable CDP capture for this session |

Port selection: the preferred port is used when it speaks **DevTools** CDP. Port 9222 is usually Chrome's, so the scanner checks 9223…9241 first and takes a port whose `/json/version` reports an Electron/DevTools `User-Agent`; only if none does, it picks the first free port. This is why `open --cdp-port 9222` on a machine with Chrome running reports `cdp: :9223 (2 targets)` — correct, not a failure.

DevTools opens the debugging port only at startup. If the IDE is already running without it, `open` reports `cdp: unavailable` with a note and `--cdp-restart` is required. The relaunch starts the IDE with the same plumbing `cli auto` needs (`--cli --remote-port <cli> --enable-service-port --ide-http-port <n> --remote-debugging-port <n> --user-data-dir <root>`); a bare `--remote-debugging-port` launch would leave the CLI unable to drive it.

If the executable is not in a default location, set `WX_AXI_IDE` to `微信开发者工具.exe` (searched: `WX_AXI_IDE`, next to `cli.bat`, `D:\微信web开发者工具\`, the two `Program Files` installs, `%LOCALAPPDATA%\微信开发者工具\`).

## Skill

`npm run build:skill` generates `skills/wechat-devtools-axi/SKILL.md` from `src/skill.ts`, capped at 2500 chars. The skill is a discovery stub; the CLI is the source of truth.

## Not implemented yet

- `eval`, `preview` / `upload`
- session hooks writer
- multi-session isolation (`WX_AXI_SESSION`)

## Verification status

`npm test` covers the mock loop and the automator driver's refs, fill, tap, stale-ref, console, network, compile fallback and status paths with a fake automator (CDP is disabled there via `skipCliCheck`).

The real path was exercised on Windows 11 against WeChat DevTools 2.02.2607171 (`D:\微信web开发者工具\微信开发者工具.exe`):

- `open` → `cli auto` → compile → snapshot: works; `cdp: :9223 (2 targets)`.
- `fill --submit` against the fixture's local HTTP server → `ok:200`; `network --grep api/search --body` returns the JSON body from CDP.
- `attach --port <n>` and `open --cdp-port 9222 --cdp-restart` both re-attach CDP (falling back to 9223 when Chrome owns 9222).
- `--no-cdp` leaves CDP off and `wx.request` capture still records status/timing.
- The automation server can answer `Tool.getInfo` while the AppService is dead; `currentPage` / `pageStack` timeouts are the real liveness signal, which is what `open` waits on.

### Fixture appid caveat

The bundled fixture uses `appid: "touristappid"`. On a **logged-in** DevTools build 2.02.2607171, a fresh launch of that project crashes the simulator:

```
[appservice] simulator launch catch error TypeError: Cannot read properties of undefined (reading 'MaxCodeSize')
[vendor-timeline] _fetchDevelopLibInfo failed type=development Error: 系统错误，错误码：41002,appid missing
```

`_fetchDevelopLibInfo` cannot resolve an appid attribute for `touristappid`, `getWxConfig` returns `{}`, and `isAttrEqual` dereferences `setting.MaxCodeSize`. `cli.bat open --project <fixture>` fails the same way with `错误码: 10 不存在此 AppID`.

The same code with a real appid and `libVersion` opens fine (`compile: ok`), so this is a DevTools limitation, not a driver bug. For local live testing, copy the fixture, set your own appid in `project.config.json`, and keep it out of the repo. `fixtures/miniapp/project.private.config.json` (`setting.urlCheck: false`) is required — `urlCheck` in `project.config.json` alone does not disable the domain check.

`preview` and `upload` are deliberately absent: they need the official `wechatide` MCP and explicit confirmation.
