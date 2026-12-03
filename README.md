# Daymark

Daymark is a private USD spending journal. The Windows app and Android app share a manual ledger, interactive spending charts, a savings forecast, and a 401(k) or Roth IRA calculator. The app opens with an empty ledger. **Explore sample ledger** opens a separate, fictional workspace.

## Install

Download the Windows installer or the Android APK from [Daymark Releases](https://github.com/Church54711/daymark/releases/latest).

- **Windows 10 or 11, x64.** Run the setup EXE as your normal Windows user, then open **Daymark** from Start. The installer keeps the app and your ledger in separate folders under your Windows profile.
- **Android 8 or later.** Download and open `Daymark-Android.apk` on the phone. If Android asks, allow the app that opened the download to install it.

## Update

Open **Connections → App updates → Check for updates** to check the latest stable release on GitHub. The check runs when you ask for it and sends no ledger records or API keys.

- **Windows.** Choose **Install update**. Daymark downloads the installer, verifies its SHA-256 against the release on GitHub, then closes so setup can replace the app. Open Daymark from Start when setup finishes.
- **Android.** Choose **Download update**, open the APK from your browser’s downloads, then tap **Update**. Android checks the app signature and keeps your records and pairing.

If you’re using version 1.0.0, install the latest release manually once to get the updater. On Windows, choose **Connections → Stop Windows host** before running the installer.

## Get started

1. Open **Daymark** from Start on Windows or from the app launcher on Android. On Windows, Daymark uses Edge for its window, with a dedicated local profile, and offers a notification-area menu.
2. Choose **Add entry** to record a purchase or income. **Import statement** reads CSV, TSV, OFX, QFX, and text-based PDF files locally. Preview dates, amounts and categories before saving. Possible duplicates, transfers and matches to previously removed purchases start unchecked. Select one individually if it represents a separate purchase. The import screen can undo the latest import while preserving entries you edited afterward. For scanned PDFs or statements with running balances, use your bank’s CSV or OFX export when available.
3. Switch **Month** to **Year** for annual totals. The annual chart compares all twelve months. Select a month to inspect it. Select a category in the spending ring to see its merchants and transactions. **Without housing** makes smaller categories easier to compare.
4. In **Planner**, enter a dated savings balance, monthly take-home income and typical expenses. A weekly or monthly cutback shows the effect on December 31. **Retirement** models monthly deposits and compound growth at the rate you enter. A 401(k) can include a monthly employer contribution. The projections omit taxes, fees, statutory limits and inflation.
5. Use **Planner → Monthly budgets** to set monthly limits for categories such as coffee or groceries. **Activity → Monthly regulars** remembers recurring payments and lets you record each one when it happens. You can name your own categories.

For overlapping statements, Daymark remembers removed purchases. Windows checks again when an offline phone reconnects. An import that Windows flags stays out of spending totals, CSV exports and portable backups while you review it. In **Connections → Changes to review**, skip a transaction Windows already removed. If two different records have matching details, you can also confirm that the new one was a separate purchase. Other purchases can still sync. Some deletions from early development builds have only an exact-file identifier. Review overlapping exports from that period individually.

Imported refunds count as money received. Cash flow includes the refund, while the spending chart shows the original purchase amount.

## Sync a phone at home

The phone can start its own ledger offline. Use a current Android System WebView. The Windows and Android apps are released together and Android updates use the same signing identity.

Connect the PC and phone to the same trusted home network. In Windows, open **Connections → Enable phone sync → Enable and pair**. Scan the QR with the phone’s camera or copy its pairing link into **Connections** on Android. Confirm on the phone. The code is single-use and expires in ten minutes. The phone verifies the PC’s certificate fingerprint before sending its device credential.

Keep the PC awake and Daymark running for sync. If the Windows firewall asks, allow Daymark on the **Private** profile. The default device port is TCP 47832. Leave router port forwarding off. Each device saves edits locally and exchanges them when the apps can reach each other. Conflicting changes appear in **Connections** for review. From the PC you can revoke an individual phone, turn off phone sync, or stop the host. When the PC’s local address changes, Daymark updates its listeners and the phone tries its saved home-network addresses and local computer name. If it still cannot reach Windows, create a fresh pairing link on the PC and use it on the phone to update the address. The original certificate identifies the PC and queued edits survive the change. If your computer has several network adapters, select the home Wi-Fi or Ethernet address in the pairing dialog.

## Appearance

Open **Appearance** in the top bar to choose system, light or dark mode, a color palette or custom accent, text size, spacing, and the dashboard layout. You can use different settings on your computer and phone.

## Optional bank and AI connections

- **Plaid** supports one US institution. The Windows user supplies Plaid developer credentials. Sandbox uses test institutions. Real accounts require an eligible Production application with Transactions access. Sign in with Plaid, choose a date range, then review posted USD transactions before importing. Disconnect in **Connections** to revoke the Plaid item. [Plaid Hosted Link](https://plaid.com/docs/link/hosted-link/)
- **Ask AI** includes local spending insights without a provider. To ask a model on Windows, connect a local OpenAI-compatible server, OpenAI, or Claude. Each question shows the financial context to be sent. Individual transactions and planner assumptions are optional. Provider accounts and any usage charges belong to the user.
- **Agent access** is off until enabled in **Connections**. Choose **Analysis only** to share transactions, summaries, and the plan with a desktop agent. **Read and edit** also lets the agent change entries and plan settings. Paste the generated MCP configuration into the agent and keep Daymark running on Windows. You can change permissions or revoke access from Connections. A permission change replaces the direct API token. An agent using a cloud model may send information it reads to its own provider.

## Data and backups

New Windows installations store data in `%LOCALAPPDATA%\Daymark`. Upgrades keep your existing data folder, records and paired devices. Windows protects the host ledger, sync identity and saved service credentials with the current user's DPAPI keys. The desktop window and Android app also maintain local IndexedDB caches for offline work. Android stores its pairing credential with Android Keystore protection. Financial entries remain accessible to the person using the unlocked device.

Use **Connections → Backup & restore** to export a portable JSON file. It contains financial records in plain text. Restore previews what will be added and preserves existing edits. You can bring back previously deleted entries. The restore receipt tracks each change through Windows confirmation and shows any conflict choices. On Android, **Connections → Ledger recovery** lets you inspect a former ledger after a Windows restore or a switch to another PC. Export a portable backup of its entries and plan, or save a recovery file with the pending changes and deletions for review. Device credentials and service keys stay out of backups. A monthly backup reminder can be snoozed. You can also export transactions as CSV for a spreadsheet. Windows retains the previous encrypted ledger save and offers recovery if the main file becomes unreadable. Keep a portable backup somewhere private for recovery after a PC or Windows profile loss.

## Build and check

On Windows with Go 1.23+ and PowerShell 7, run `./package-windows.ps1` to build the x64 app. Then run `./package-installer.ps1` to wrap that executable in the per-user setup EXE. The installer build uses a checksum-verified portable NSIS compiler. For an offline build, pass `-CompilerArchive <path-to-nsis-3.13.zip>`.

For Android use `./android/package.ps1 -SdkRoot <sdk>` with JDK 17+, Android SDK Platform 36 and Build Tools 35.0.0. The packaging script uses a stable local release signing key and verifies the APK signature and embedded UI files. Retain the original signing identity to ship Android updates.

Run `go test ./...`, `go vet ./...`, `npm ci`, `npm test`, and `npm run test:e2e`. The browser suite uses installed Edge on Windows, temporary ledgers, synthetic financial data, and loopback-only sockets. Its Android bridge simulation exercises the shared UI and Windows sync protocol. The Android project also includes JVM tests for the native transport.
