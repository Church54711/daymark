# Daymark

Daymark is a private USD spending journal for Tina. The Windows app and Android app share a manual ledger, interactive spending charts, a savings forecast, and a 401(k) or Roth IRA calculator. The app opens with an empty ledger. **Explore sample ledger** opens a separate, fictional workspace.

## Get started

1. Open `dist/Daymark.exe` on Windows 10 or 11. Keep it at a stable location. The app uses Edge for its window, with a dedicated local profile, and offers a notification-area menu.
2. Choose **Add entry** to record a purchase or income. **Import statement** reads CSV, TSV, OFX, QFX, and text-based PDF files locally. Preview dates, amounts and categories before saving. CSV or OFX works best for scanned PDFs and statements with running balances.
3. Switch **Month** to **Year** for annual totals. Select a slice or category in the spending ring to see where the money went.
4. In **Planner**, enter a dated savings balance, monthly take-home income and typical expenses. A weekly or monthly cutback shows the effect on December 31. **Retirement** models monthly deposits and compound growth at the rate you enter. A 401(k) can include a monthly employer contribution. The projections omit taxes, fees, statutory limits and inflation.

## Sync a phone at home

Install `dist/Daymark-Android.apk` on Android 8 or later with a current Android System WebView. The phone can start its own ledger offline. Updates use the same Android signing identity.

Connect the PC and phone to the same trusted home network. In Windows, open **Connections → Enable phone sync → Enable and pair**. Scan the QR with the phone’s camera or copy its pairing link into **Connections** on Android. Confirm on the phone. The code is single-use and expires in ten minutes. The phone verifies the PC’s certificate fingerprint before sending its device credential.

Keep the PC awake and Daymark running for sync. If the Windows firewall asks, allow Daymark on the **Private** profile. The default device port is TCP 47832. Leave router port forwarding off. Each device saves edits locally and exchanges them when the apps can reach each other. Conflicting changes appear in **Connections** for review. From the PC you can revoke an individual phone, turn off phone sync, or stop the host. If the PC’s network address changes, turn phone sync off and back on, create a new pairing link on Windows and reconnect the phone.

## Appearance

Open **Appearance** in the top bar to choose system, light or dark mode, a color palette or custom accent, text size, spacing, and the dashboard layout. Preferences stay on the device so Tina can use different settings for her monitor and phone.

## Optional bank and AI connections

- **Plaid** supports one US institution. The Windows user supplies Plaid developer credentials. Sandbox uses test institutions. Real accounts require an eligible Production application with Transactions access. Sign in with Plaid, choose a date range, then review posted USD transactions before importing. Disconnect in **Connections** to revoke the Plaid item. [Plaid Hosted Link](https://plaid.com/docs/link/hosted-link/)
- **Ask AI** includes local spending insights without a provider. To ask a model on Windows, connect a local OpenAI-compatible server, OpenAI, or Claude. Each question shows the financial context to be sent. Individual transactions and planner assumptions are optional. Provider accounts and any usage charges belong to the user.
- **Agent access** is a separate permission in **Connections**. Copy the generated MCP configuration into a trusted desktop agent. It can read and change ledger entries and the savings plan. The PC must be running Daymark. Revoke access from the same screen. An agent using a cloud model may send information it reads to its own provider.

## Data and backups

The Windows data directory defaults to `%LOCALAPPDATA%\TinaBudget`. Windows protects the host ledger, sync identity and saved service credentials with the current user's DPAPI keys. The desktop window and Android app also maintain local IndexedDB caches for offline work. Android stores its pairing credential with Android Keystore protection. Financial entries remain accessible to the person using the unlocked device.

Use **Connections → Backup & restore** to export a portable JSON file. It contains financial records in plain text. Restore previews what will be added and preserves existing edits. Device credentials and service keys stay out of backups.

## Build and check

On Windows with Go 1.23+ and PowerShell 7, run `./package-windows.ps1`. For Android use `./android/package.ps1 -SdkRoot <sdk>` with JDK 17+, Android SDK Platform 36 and Build Tools 35.0.0. The packaging script uses a stable local release signing key and verifies the APK signature and embedded UI files. Retain the original signing identity to ship Android updates.

Run `go test ./...`, `go vet ./...`, `npm ci`, `npm test`, and `npm run test:e2e`. The browser suite uses installed Edge on Windows, temporary ledgers, synthetic financial data, and loopback-only sockets. Its Android bridge simulation exercises the shared UI and Windows sync protocol. The Android project also includes JVM tests for the native transport.
