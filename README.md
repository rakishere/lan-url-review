# LAN URL Review

Browser URL logging for Windows machines you own, reviewed from a desktop app on the same home network. Nothing leaves the LAN and nothing phones home.

It is deliberately not stealthy. The extension shows a **LOG** badge on its toolbar icon, the tooltip and popup say "Browsing on this PC is logged", and it is listed normally in the browser's extensions page. Anyone using a monitored machine should be told it is logged.

## Components

| Folder | What it is | Runs as | Listens on |
| --- | --- | --- | --- |
| `extension/` | Manifest V3 extension for Edge and Chrome. Reports top-frame navigations and tab close events. | The browser user | - |
| `agent/native-host/` | Native messaging host (Node). Adds the Windows user name and forwards events to the agent. Spools to `%LOCALAPPDATA%\LanUrlReview` if the agent is down. | The browser user | - |
| `agent/src/` | Agent (Node, no npm dependencies). Encrypted SQLite store, loopback ingest, LAN HTTPS API, retention purge. | SYSTEM (scheduled task at boot) | `127.0.0.1:47811` (ingest), `<LAN IP>:47810` (API) |
| `registry-service/` | Elevated registry service (.NET 10, Windows service). The only component that writes the registry, and only the incognito/guest policy values. | LocalSystem | `127.0.0.1:47812` |
| `viewer/` | Desktop viewer (Electron). Machine/user/time filters, sortable log table, live WebContentsView pane, incognito toggle. | You, on any LAN PC | - |
| `installer/` | `install.ps1`, `uninstall.ps1` and shared `common.ps1`. | Administrator | - |

Flow: browser → extension → native host → `127.0.0.1:47811` → agent → `events.db`. The viewer goes to `https://<agent LAN IP>:47810` with a bearer token. The agent goes to `127.0.0.1:47812` with a shared secret, and the registry service writes the policy.

## Requirements

- Windows 10 or 11, x64 or **ARM64**. Everything runs natively on ARM64:
  - Agent and native host: Node.js **22.13+** (use the ARM64 installer on ARM64 PCs). It uses Node's built-in `node:sqlite`, so there are no native npm modules and no prebuild gaps.
  - Registry service: published self-contained for `win-arm64` or `win-x64`, so the monitored PC does not need .NET installed.
  - Viewer: Electron ships `win32-arm64` builds (verified: the downloaded `electron.exe` is an ARM64 binary).
- Microsoft Edge and/or Google Chrome.
- To build: the .NET 10 SDK (for the registry service) and npm (for the viewer).

**Firefox is not supported** (skipped). The policy reference includes `DisablePrivateBrowsing`, but the extension and native host are Chromium-only.

## 1. Extension

Build it:

```powershell
cd extension
node tools/build.mjs
```

This produces:
- `extension/dist/dev/` - unpacked build with a pinned key. **Dev extension ID: `gkphmfkmbfkodeiakgphodiebijgpjbk`** (from `tools/key.pem`, which is gitignored; keep it to keep the ID).
- `extension/dist/store.zip` - the package to upload to the stores (no key; the store assigns the ID).

### Why it goes through the stores

On a home PC that is not domain-joined or MDM-managed, Edge and Chrome ignore `ExtensionInstallForcelist` entries for extensions that are not in their own store. So:

1. **Edge Add-ons** (free): sign up at Partner Center, upload `store.zip`, and set visibility to **Hidden** (unlisted). Note the assigned extension ID.
2. **Chrome Web Store** ($5 one-time developer fee): upload `store.zip` with visibility **Unlisted**. Note the assigned extension ID.
3. Pass both IDs to the installer (below). It writes the force-install policy and adds them to the native host's allowed origins.

Store listing text should say plainly what the extension does (the popup text is a good basis).

### Testing before the store listing exists

Install with `-DevExtensionId gkphmfkmbfkodeiakgphodiebijgpjbk`. Then in each browser profile open `edge://extensions` or `chrome://extensions`, turn on Developer mode, click **Load unpacked**, and pick `extension\dist\dev`. Unpacked extensions are not forced, so a user can remove them.

## 2. Install the agent on each monitored PC

From an elevated PowerShell in the repo folder:

```powershell
# Store IDs (normal use)
.\installer\install.ps1 -EdgeExtensionId <edge id> -ChromeExtensionId <chrome id>

# Options
# -DevExtensionId gkphmfkmbfkodeiakgphodiebijgpjbk also allow the unpacked dev build
# -Subnet 192.168.1.0/24 default: auto-detected from the adapter with a default gateway
# -RetentionDays 90 events older than this are purged hourly (0 = keep forever)
# -ApiPort 47810
# -FirewallProfile Private Private | Domain | Private,Domain
# -NewCertificate replace the TLS certificate (viewers must re-add the machine)
```

If `registry-service\publish\<win-arm64|win-x64>` does not exist, the installer builds it with `dotnet publish`, which needs the .NET SDK. To install on a PC without the SDK, prebuild it on your dev machine and copy the repo over:

```powershell
dotnet publish registry-service -c Release -r win-arm64 --self-contained -p:PublishSingleFile=true -o registry-service\publish\win-arm64
dotnet publish registry-service -c Release -r win-x64 --self-contained -p:PublishSingleFile=true -o registry-service\publish\win-x64
```

The installer prints the values the viewer needs: host/IP, port, **API token** and **certificate fingerprint**. To show them again as admin:

```powershell
Get-Content C:\ProgramData\LanUrlReview\api-token
Get-Content C:\ProgramData\LanUrlReview\tls.fingerprint
```

**Network profile:** the firewall rule applies to the Private profile by default. If Windows has the home network set to **Public**, viewers cannot connect until you switch it to Private (Settings > Network & internet > your connection > Private network). The installer warns about this. It never opens the port on the Public profile by itself.

Restart Edge/Chrome after installing so they pick up the policies and the native host.

## 3. Viewer

```powershell
cd viewer
npm install
npm start
```

If `npm install` skipped Electron's download (no `node_modules\electron\dist`), run `node node_modules/electron/install.js`.

Add a machine: **Machines... > Add a machine**, then enter a name, the host/IP, port `47810`, the API token and the fingerprint printed by the installer. The viewer then:
1. fetches the agent's certificate without sending anything, and refuses it if the SHA-256 fingerprint differs from what you typed,
2. calls the API once with the token to prove it works,
3. saves the entry. The token is encrypted with Windows DPAPI via Electron safeStorage, in `%APPDATA%\lan-url-review-viewer\agents.json`.

### Trusting the self-signed certificate

You do not need to add the agent certificate to the Windows certificate store. The viewer **pins** each agent's certificate: it is the only trust anchor for that agent, and its fingerprint must match exactly. If an agent gets a new certificate (`-NewCertificate`), remove the machine in the viewer and add it again with the new fingerprint. (To call the API from other tools such as curl, use the agent's certificate as the CA, or compare the fingerprint yourself.)

### Using it

- Pick **Machine**, **User**, **From**/**To** (your local time), then **Apply**. Click a column header to sort. Times are stored in UTC and shown in this PC's local time. **Closed** shows `still open` for pages that are still open; hover to see why a page closed (tab closed, navigated away, browser quit).
- Click a row to open that URL live in the right pane. This is a **fresh visit** using the viewer's own browser session, not a replay. The amber notice stays visible. URLs that look like actions (sign-out, unsubscribe, one-time or token links, confirm/verify/reset, delete/cancel) are **not** auto-loaded; you get a "Load it anyway" button. The pane blocks downloads, permission prompts and pop-up windows.
- **Incognito** switch: on = allowed, off = blocked (incognito, InPrivate and guest mode). The scope is **This user** (that user's `HKU\<SID>` hive) or **Whole machine** (`HKLM`). It shows the state read back from the registry. A whole-machine block overrides a per-user setting, and the label then says "Blocked (machine)". Browsers apply the change after a restart (or at `edge://policy` / `chrome://policy` > Reload policies).
- **LIVE** keeps **To** at now and reloads the list every 5 seconds. **Refresh** reloads now and clears the AI scan colors (so does **Apply**).
- **AI scan** flags pages that may be inappropriate for kids: red (with a category label and reason on hover), green (looks fine), or grey (not checked). It shows a banner and a Windows notification when anything is flagged. In LIVE mode, after one scan, new rows are scanned as they arrive.

### AI scan internals

- Code: `viewer/src/main/ai-scan.ts`. First an instant rule check (known adult/gambling/dating/chat domains, unambiguous words matched as whole words so "Essex" does not match), then a local **Ollama** model with a JSON-schema reply and a fixed category list, in batches of 20.
- Default model `gemma4:e4b-it-qat`, at `http://127.0.0.1:11434`. The model list comes from Ollama; the choice is saved in `%APPDATA%\lan-url-review-viewer\ai-settings.json`. The server address must be loopback or a private LAN IP: logged URLs never leave the home network.
- Only host, path, search terms (`q`, `query`, `search_query`, ...) and page title are sent to the model. All other query parameters, which often hold login or reset tokens, are dropped.
- Verdicts are cached per model and address for the viewer session, so repeated sites and re-scans are instant.

## Development (no admin needed)

```powershell
cd extension; node tools/build.mjs # dev ID: gkphmfkmbfkodeiakgphodiebijgpjbk
cd ..\agent; npm run dev:setup # .devdata: token, secret, cert; HKCU native host registration
npm run dev # agent with the API on 127.0.0.1:47810 only
npm run smoke # end-to-end test on spare ports with a temp DB
dotnet run --project ..\registry-service -- --data-dir ..\agent\.devdata # reads work; writes need admin
cd ..\viewer; npm install; npm start # add 127.0.0.1:47810 with the token/fingerprint dev:setup printed
```

Then load `extension\dist\dev` unpacked in Edge or Chrome. The extension connects to the dev native host, and visits appear in the viewer.

`LUR_SCREENSHOT=out.png npm start` saves a screenshot of the viewer and quits (used for checks).

## Data model

`events` (SQLite, `C:\ProgramData\LanUrlReview\events.db`):

| Column | Notes |
| --- | --- |
| `id` | |
| `windows_user` | as reported by the native host (`os.userInfo().username`) |
| `browser` | `edge`, `chrome` or `chromium` |
| `profile_id`, `session_id` | added: a random ID per browser profile and per browser run, so tab IDs from different profiles or runs never get mixed up |
| `tab_id` | |
| `url` | AES-256-GCM encrypted |
| `url_hash` | added: keyed HMAC of the URL, used to spot repeats without decrypting |
| `title` | AES-256-GCM encrypted, nullable |
| `opened_at` | UTC epoch ms, from `webNavigation.onCommitted` (top frame). SPA `history.pushState` changes count as navigations. |
| `closed_at` | UTC epoch ms, nullable (= still open) |
| `close_reason` | `closed` (tab removed), `navigated` (same tab committed another URL), `browser_quit` |

A `sessions` table records the last native host heartbeat (every 60 s) per browser run. When the browser closes normally, the native host sees its pipe close and sends `browser_quit` right away. After a crash, shutdown or sleep, open rows are closed at the last heartbeat the next time that browser profile starts.

## Security model

- **LAN only.** The API binds to this PC's address inside the configured subnet, never `0.0.0.0`. The agent refuses to start the API for a non-private (RFC 1918) subnet. It drops connections from outside the subnet, and the firewall rule is limited to the subnet (`RemoteAddress`), the node.exe program and the Private profile.
- **API auth.** A bearer token (256-bit random, created at install) is required on every request. It is compared in constant time, and an IP is rate-limited after 10 failures a minute. The API runs over TLS 1.2+ with a self-signed certificate that the viewer pins.
- **Registry isolation.** The registry service listens on `127.0.0.1` only. It needs a separate shared secret that only SYSTEM and Administrators can read, and it refuses requests carrying a browser `Origin` header. It can only set or remove 4 fixed values (`IncognitoModeAvailability`, `InPrivateModeAvailability`, and the two `BrowserGuestModeEnabled`). The only part of a registry path that comes from a request is a SID, and only after it matches a local profile.
- **Ingest.** The ingest port is loopback only. It requires a custom header and rejects any `Origin` header, so web pages cannot post fake events. Payloads are validated strictly: http(s) URLs only, size limits, known event types.
- **At rest.** URLs and titles are encrypted with AES-256-GCM. The key is wrapped with DPAPI under the SYSTEM account and stored in `C:\ProgramData\LanUrlReview`, which only SYSTEM and Administrators can open. Retention purges old rows hourly. For full-disk protection, turn on BitLocker / Device Encryption.
- **Logs.** `agent.log` never contains URLs, titles or tokens. Error text is scrubbed of URLs.
- **No outbound traffic.** The agent, native host and registry service make no connections other than loopback. The viewer only contacts the agents you add, plus the sites you open in the live pane.

## Known limits

- Browser-only: other apps are not captured. If incognito stays allowed, incognito windows are not logged (the extension is `"incognito": "not_allowed"`).
- Opened/closed times are best-effort. If a browser's background worker is restarted (for example, the extension is updated or reloaded), its open rows may be closed early as `browser_quit`.
- **Per-user incognito needs the user signed in** (their registry hive must be loaded; a locked session is fine). Otherwise use Whole machine, or retry when they are signed in.
- The user name comes from the native host running as that user. A local user who deliberately posts to the loopback ingest port could add fake rows (for any user name). They cannot read or delete the log.
- Events waiting in the per-user spool (only while the agent is down) are plaintext in that user's own `%LOCALAPPDATA%\LanUrlReview`.
- The viewer runs from source (`npm start`). Packaging it as an installer (for example with electron-builder, target `win32-arm64`) is not set up yet.

## Uninstall

On the monitored PC, from an elevated PowerShell:

```powershell
.\installer\uninstall.ps1 # removes everything, including the log, and re-allows incognito
.\installer\uninstall.ps1 -KeepData # keep C:\ProgramData\LanUrlReview (log, token, cert)
.\installer\uninstall.ps1 -KeepPolicies # leave the incognito policies as they are
```

Then restart Edge/Chrome. In the viewer, remove the machine under **Machines...**. To undo the dev setup, delete `HKCU\SOFTWARE\Google\Chrome\NativeMessagingHosts\com.lanurlreview.host`, the same key under `HKCU\SOFTWARE\Microsoft\Edge\NativeMessagingHosts`, and `agent\.devdata`.

## License

MIT. See [LICENSE](LICENSE).
