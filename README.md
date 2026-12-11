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
- a page that exposes no WXML nodes (canvas/webview) prints the root plus a `note:` pointing at `shot` / `console` / `network`
- error codes worth branching on: `PAGE_UNRESPONSIVE` (dead page channel, handled automatically where possible), `ACTION_LOST` (an action could not be confirmed after a restart), `NO_HISTORY` (`back` with a single-page stack), `BACK_FAILED` (the IDE rejected the navigation)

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
- If `cli auto` reports the IDE already running but never opens an automation port, `open` quits DevTools and relaunches it once instead of failing with `LAUNCH_FAILED`.
- After a tap, the returned snapshot follows a late navigation (`settleSnapshot`), so the refs belong to the page the action landed on.

## Network capture

Response bodies come from the automator CDP bridge, not from an Electron debugging port: `mini.CDP()` enables `App.CDPEnable`, streams `App.CDPEvent` frames and forwards `App.CDPCommand`, which exposes the page `Network` domain including `Network.getResponseBody`. Capture therefore needs no `--remote-debugging-port` and no IDE restart — current DevTools builds refuse a direct launch with that flag.

What it records: `XHR` / `Fetch` / `Document` requests with method, URL, status, elapsed time and body (8 KB cap). Bodies are fetched per request and waited for by `network`, so a body usually lands on the first read. The app-layer `wx.request` wrapper independently records status and timing, which is what keeps `network` useful when capture is off.

| Flag | Meaning |
|---|---|
| `--no-cdp` | disable automator CDP capture for this session |
| `--cdp-port`, `--cdp-restart` | accepted for compatibility, no effect |

`open` prints `cdp: on (automator bridge)` when capture is live, `cdp: off` for `--no-cdp`, and `cdp: unavailable (automator bridge)` plus a `note:` when the installed automator build has no `CDP()` bridge.

## Skill

`npm run build:skill` generates `skills/wechat-devtools-axi/SKILL.md` from `src/skill.ts`, capped at 2500 chars. The skill is a discovery stub; the CLI is the source of truth.

## Not implemented yet

- `eval`, `preview` / `upload`
- session hooks writer
- multi-session isolation (`WX_AXI_SESSION`)

## Verification status

`npm test` covers the mock loop plus the automator driver with fakes: refs/fill/tap/assert/back, console and network capture, compile fallback, splash settle, page-channel recovery (restart-once and `ACTION_LOST`), sub-package discovery, late-navigation snapshots, and automator-CDP bodies.

The real path was exercised on Windows 11 against the installed WeChat DevTools (project `D:\fanxiaoyi\miniapp\dist\dev\mp-weixin`):

- fresh `open` → `cli auto` → splash hand-over → compile → snapshot; reuse `open` ≈2s; an `open` that finds a stale IDE recycles DevTools automatically.
- `network --grep operations/home --body` returns the JSON body with `cdp: on (automator bridge)`.
- `tap` into a sub-package page returns that page's snapshot; `back` returns to the previous page; `back` with a single-page stack reports `NO_HISTORY`.
- Canvas/rich pages print `note: no WXML elements on this page`, and `shot` still captures the simulator.
- `--no-cdp` keeps `network` working from the app-layer wrapper (status/timing, no bodies).
- A wedged page channel (forced by shrinking the query timeout) triggers exactly one IDE restart; actions report `ACTION_LOST` after the session recovers instead of replaying.

### Fixture appid caveat

The bundled fixture uses `appid: "touristappid"`. On a **logged-in** DevTools build 2.02.2607171, a fresh launch of that project crashes the simulator:

```
[appservice] simulator launch catch error TypeError: Cannot read properties of undefined (reading 'MaxCodeSize')
[vendor-timeline] _fetchDevelopLibInfo failed type=development Error: 系统错误，错误码：41002,appid missing
```

`_fetchDevelopLibInfo` cannot resolve an appid attribute for `touristappid`, `getWxConfig` returns `{}`, and `isAttrEqual` dereferences `setting.MaxCodeSize`. `cli.bat open --project <fixture>` fails the same way with `错误码: 10 不存在此 AppID`.

The same code with a real appid and `libVersion` opens fine (`compile: ok`), so this is a DevTools limitation, not a driver bug. For local live testing, copy the fixture, set your own appid in `project.config.json`, and keep it out of the repo. `fixtures/miniapp/project.private.config.json` (`setting.urlCheck: false`) is required — `urlCheck` in `project.config.json` alone does not disable the domain check.

`preview` and `upload` are deliberately absent: they need the official `wechatide` MCP and explicit confirmation.
