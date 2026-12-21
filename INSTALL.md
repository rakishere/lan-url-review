# LAN URL Review - Installation Guide

Follow this guide to set up browsing logs on any Windows PC you own, and to review them from your own PC on the same home network.

There are two roles:

- **Monitored PC**: the PC whose Edge browsing is logged. It runs the agent and the browser extension.
- **Viewer PC**: your PC, where you review the logs. It runs the viewer app. One PC can be both.

Tell everyone who uses a monitored PC that their browsing is logged. The extension also shows a "LOG" badge in Edge.

---

## Part 1 - One-time preparation on your dev PC

You need this repository, Node.js and the .NET 10 SDK. Do this once, and again whenever the code changes.

1. Open PowerShell in the folder where you cloned this repository.
2. Build the install bundle:
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\installer\make-bundle.ps1
   ```
3. The result is `dist\LanUrlReview-install.zip`. It works on x64 and ARM64 PCs and contains no passwords or keys. Each PC creates its own during install.

---

## Part 2 - Install on a monitored PC

Repeat for each PC you want to monitor. You need an administrator account on that PC.

### 2.1 Install Node.js

1. On the monitored PC, open Settings > System > About and look at **System type**.
2. Go to https://nodejs.org and download the **LTS** Windows Installer (.msi):
   - "ARM-based processor": the **ARM64** installer.
   - Otherwise: the **x64** installer.
3. Run it and accept the defaults.

### 2.2 Set the network to Private

The viewer on another PC can only connect if Windows treats your home network as Private.

1. Settings > Network & internet > Wi-Fi (or Ethernet) > your network.
2. Choose **Private network**.

Do this only for your home network. Public networks such as cafes stay Public, and the agent stays closed there.

### 2.3 Copy and extract the bundle

1. Copy `LanUrlReview-install.zip` to the PC (USB stick, OneDrive or a shared folder).
2. Extract it to `C:\LanUrlReview-install`.

### 2.4 Run the installer

1. Start > type **PowerShell** > right-click > **Run as administrator**.
2. Run one of these:

   If the extension is published in the Edge store (use your store ID):
   ```powershell
   cd C:\LanUrlReview-install
   powershell -ExecutionPolicy Bypass -File .\installer\install.ps1 -EdgeExtensionId <store extension ID>
   ```

   If it is not published yet (you will load it by hand in step 2.5):
   ```powershell
   cd C:\LanUrlReview-install
   powershell -ExecutionPolicy Bypass -File .\installer\install.ps1 -DevExtensionId gkphmfkmbfkodeiakgphodiebijgpjbk
   ```

3. At the end it prints **Name, Host or IP, Port, API token and Fingerprint**. Keep these for Part 4. Treat the token like a password: do not email it or paste it into chats.
4. Check that the output says `network profile: Private`. If it says Public, redo step 2.2.

To show the token and fingerprint again later (admin PowerShell):
```powershell
Get-Content C:\ProgramData\LanUrlReview\api-token
Get-Content C:\ProgramData\LanUrlReview\tls.fingerprint
```

### 2.5 Add the extension to Edge

**If you used `-EdgeExtensionId` (store version):** restart Edge. It installs the extension by itself within a minute or two, and users cannot remove it. Check `edge://extensions`: it shows a "managed by your organization" icon and no Remove button.

**If you used `-DevExtensionId` (unpacked version):**

1. In the same admin PowerShell, copy the extension where users cannot change it:
   ```powershell
   Copy-Item .\extension\dev "C:\Program Files\LanUrlReview\extension" -Recurse -Force
   ```
2. Sign in to each Windows account you want to monitor. In Edge, open `edge://extensions`.
3. Turn on **Developer mode**, click **Load unpacked**, and select `C:\Program Files\LanUrlReview\extension`.
4. Pin the extension (puzzle icon > pin). Its icon shows the **LOG** badge.

Users can remove an unpacked extension. Use the store version when you need it to stay installed.

### 2.6 Lock it down

- Make the accounts you monitor **Standard** users, not Administrators (Settings > Accounts > Other users > Change account type). Administrators can remove policies and services.
- After Part 4, turn off **Incognito** for these users in the viewer (Part 5).

---

## Part 3 - Set up the viewer PC (one time)

The viewer runs from the project folder on your dev PC.

1. Install Node.js (as in 2.1) if it is not there yet.
2. Open PowerShell in the project folder and run:
   ```powershell
   cd viewer
   npm install
   cd ..
   npm run viewer
   ```
3. If the viewer does not start and `viewer\node_modules\electron\dist` is missing, run `node viewer\node_modules\electron\install.js` and try again.

4. Create a shortcut so you can start the viewer without a command window:
   ```powershell
   npm run shortcut                 # Start Menu: "URL Review"
   npm run shortcut -- --desktop    # also on the Desktop
   ```
   Then open it from the Start Menu, or right-click it > **Pin to taskbar**. Run `npm run shortcut` again after you pull code changes (it also rebuilds the viewer).

Without the shortcut, `npm run viewer` in the project folder starts it.

**For the AI scan (optional):** install Ollama from https://ollama.com on the viewer PC, then run `ollama pull gemma4:e4b-it-qat` once. Ollama starts with Windows. The scan only talks to Ollama on this PC or your home network; the URLs never go to the internet.

---

## Part 4 - Add a monitored PC to the viewer

1. In the viewer, click **Machines...**.
2. Under **Add a machine**, enter the values the installer printed:
   - Name (for example `Kids-PC`)
   - Host or IP
   - Port (`47810`)
   - API token
   - Certificate fingerprint
3. Click **Verify and add**. The viewer checks the fingerprint and the token before saving.

If it fails:

| Message | What to do |
| --- | --- |
| Cannot reach the agent / timed out | Monitored PC is off, asleep, or its network is Public (step 2.2). |
| Connection refused | The agent is not running. Restart the monitored PC, or see Troubleshooting. |
| Fingerprint does not match | You typed it wrong, or the PC was reinstalled with a new certificate. Get the current one (step 2.4). |
| Rejected the token (401) | The token is wrong. Get it again (step 2.4). |

---

## Part 5 - Daily use

1. Pick **Machine** and **User**, set **From** and **To**, click **Apply**.
2. Click a column header to sort. "still open" means the page is still open.
3. Click a row to open that page in the right pane. It is a new visit made by your viewer, not a recording of what the user saw. Links that look like sign-out, unsubscribe or one-time links are not opened automatically. Click **Load it anyway** if you are sure.
4. **Incognito** switch: off = InPrivate and Guest mode blocked. Choose **This user** or **Whole machine**. Per-user changes only work while that user is signed in. Users must restart Edge for a change to take effect.
5. **LIVE**: tick it to keep **To** at "now". The list updates itself every 5 seconds, so new pages appear as they are opened. Untick it to go back to a fixed time window.
6. **Refresh**: reloads the list right away and removes the AI scan colors.
7. **AI scan**: checks every page in the list for content that is not suitable for kids (adult, dating, gambling, violence, drugs, self-harm, hate, weapons, stranger chat, filter-bypass tools).
   - Red rows may be inappropriate. The label shows the category; hover the row to see why. A red banner shows the count, and Windows shows a notification.
   - Green rows look fine. Grey means a page could not be checked (for example, Ollama is not running).
   - In LIVE mode, after one scan, new pages are scanned automatically as they arrive. The colors stay until you press **Refresh** or **Apply**.
   - It runs on your own PC with Ollama (see Part 3). Only the site, the path, search terms and the page title are checked; login tokens in addresses are removed first.
   - The scan is a helper, not a guarantee: it can miss things and sometimes flags harmless pages. Choose a different model in the list next to the button if you have one installed.

---

## Part 6 - Update or remove

**Update a monitored PC** (after code changes): build a new bundle (Part 1), extract it over `C:\LanUrlReview-install`, and run the same installer command again. It keeps the token, certificate and logs. For the unpacked extension, repeat the copy in step 2.5.1, then click the reload icon on the extension in `edge://extensions`.

**Move from the unpacked extension to the store version:** run the installer again with `-EdgeExtensionId <store ID>`, then remove the unpacked copy in `edge://extensions`. Otherwise visits are logged twice.

**Remove from a monitored PC** (admin PowerShell):
```powershell
cd C:\LanUrlReview-install
powershell -ExecutionPolicy Bypass -File .\installer\uninstall.ps1
```
This deletes the logs and allows Incognito again. Add `-KeepData` to keep the logs. Then remove the PC under **Machines...** in the viewer.

---

## Troubleshooting

Run these in an admin PowerShell on the monitored PC.

| Check | Command | Expected |
| --- | --- | --- |
| Agent running | `Get-ScheduledTask "LanUrlReview Agent" \| Select State` | Running |
| Registry service running | `Get-Service LanUrlReviewRegistry` | Running |
| API listening on the LAN address only | `Get-NetTCPConnection -LocalPort 47810 -State Listen` | the PC's LAN IP, never 0.0.0.0 |
| Extension can deliver events | `Get-NetTCPConnection -LocalPort 47811 -State Listen` | 127.0.0.1 |
| Firewall rule limited to the LAN | `Get-NetFirewallRule -Name LanUrlReview-API \| Get-NetFirewallAddressFilter` | RemoteAddress = your subnet |
| Agent log | `Get-Content C:\ProgramData\LanUrlReview\agent.log -Tail 30` | no repeated ERROR lines |
| Edge policies | open `edge://policy` | ExtensionInstallForcelist / InPrivateModeAvailability as expected |

Common fixes:

- **No rows for a user**: the extension is not loaded in that user's Edge profile, or the LOG badge is grey (the extension cannot reach the agent). Restart Edge, then check the agent is running.
- **Restart the agent**: `Stop-ScheduledTask "LanUrlReview Agent"; Start-ScheduledTask "LanUrlReview Agent"`
- **"address already in use" in agent.log**: another copy of the agent is running (for example a developer `npm run dev`). Close it. The installed agent retries every 30 seconds.
- **Incognito switch says "not signed in"**: the user must be signed in (a locked screen is fine), or use **Whole machine**.
