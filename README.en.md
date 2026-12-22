# ClamAV Mail Check

This Thunderbird extension scans messages locally with ClamAV. Version **0.30.6** of the integrated Ubuntu/macOS/Windows scanner is available as a [GitHub pre-release](https://github.com/jidaikobo-shibata/thunderbird-clamav/releases/tag/v0.30.6). No separately installed helper or Native Messaging registration is required. This exact XPI was tested on Apple Silicon macOS with Thunderbird 153.9.0 ESR; see the limitations below.

The optional encrypted ZIP preference excludes an incomplete scan from attention counts and alerts when its only finding is an encrypted ZIP. It applies to existing history. The ZIP contents remain marked as unscanned.

When an automatic receipt cannot distinguish the original copy, the scanner can inspect up to three current candidates under the account's automatic scan conditions. Open the candidate results from the original row. For four to twenty candidates, use “Find candidates to scan” to select them manually.


## Requirements

- The common XPI targets Thunderbird 153.0 through 162.*. Version 0.30.6 was tested for scanning, upgrade retention and restart with Thunderbird 153.9.0esr on macOS 15.6.1, Apple Silicon. This exact XPI has not been tested on Thunderbird 160, 161 or 162, Intel Mac, Ubuntu or Windows and is offered as a pre-release with these limitations. Earlier Ubuntu validation used 153.7.0esr. See [validation results and limitations](experiments/direct-runtime/README.md).
- Install ClamAV and current definitions separately. Ubuntu and macOS require Python 3.10+.
- Windows 11 x64 was tested with Thunderbird 153.7.0 ESR and 160.0, ClamAV 1.5.5 and Python 3.15.2. See the Windows setup below.
- macOS: standard Homebrew ClamAV, with either Homebrew Python or Python from python.org. Intel Mac paths are implemented but hardware validation remains outstanding.
- Ubuntu: `/usr/bin/python3`, `/usr/bin/clamscan`, and optionally `/usr/sbin/clamd` for repeated scans. Snap/Flatpak is not validated.

Version 0.20.0a7 was reported working well by users on Ubuntu and Apple Silicon Mac. Intel Mac hardware validation is planned and remains outstanding.

## Install prerequisites

On Ubuntu/Debian, this command changes OS packages:

```bash
sudo apt install clamav clamav-daemon clamav-freshclam
```

On macOS with Homebrew already installed, this adds ClamAV, Python and necessary package dependencies. Omit `python` if a supported python.org installation already exists:

```bash
brew install clamav python
```

Complete the first FreshClam definition update before scanning. The extension uses `/opt/homebrew/var/lib/clamav` on Apple Silicon and `/usr/local/var/lib/clamav` on Intel. Settings displays commands for your CPU. Example for Apple Silicon, when no existing FreshClam configuration is available:

```bash
mkdir -p /opt/homebrew/var/lib/clamav
(
  set -C
  printf '%s\n' \
    'DatabaseDirectory /opt/homebrew/var/lib/clamav' \
    'DatabaseMirror database.clamav.net' \
    > "$HOME/clam-mail-freshclam.conf"
)
freshclam --config-file="$HOME/clam-mail-freshclam.conf"
```

Creation refuses to overwrite an existing configuration file; inspect it if this fails. On Intel, replace `/opt/homebrew` with `/usr/local`. FreshClam downloads from the official mirror. Repeat the FreshClam command regularly. Scanning continues with older definitions and Settings shows a warning after three days. The extension does not configure automatic definition updates. See the [official ClamAV installation guide](https://docs.clamav.net/manual/Installing/Packages.html).

No `brew services` registration is needed. The extension starts its own foreground scanner only when required. Do not disable signatures, Gatekeeper or other protections. Additional Full Disk Access is not part of this procedure.

Executable discovery uses fixed installation locations, validates symlink targets and ownership/permissions, and checks versions. Python candidates are standard Homebrew locations and `/Library/Frameworks/Python.framework/Versions/Current/bin/python3`. The macOS-provided Python is not used. Arbitrary commands, paths and ClamAV options cannot be supplied through messages or the UI. Custom Homebrew prefixes, MacPorts and ClamXAV installations are outside this version's supported paths; existing products and services are left in place.

### Windows x64

Use Thunderbird 153.0 through 162.*, the official x64 ClamAV MSI in its default Program Files location, and a per-user installation of 64-bit python.org CPython 3.13, 3.14 or 3.15. The extension checks the default Python install manager and classic installer directories under `%LOCALAPPDATA%` (`Python\pythoncore-3.XX-64` or `Programs\Python\Python3XX`). Reparse points are rejected. Keep the default installation directory permissions. [ClamAV downloads](https://www.clamav.net/downloads) and [Python for Windows](https://www.python.org/downloads/windows/).

Under the same Windows account, both apps default to `%LOCALAPPDATA%\ClamAV\database`. Upgrade the add-on first, stop any scheduled tasks that invoke FreshClam directly, then enable updates in clamav-gui. Existing legacy GUI selections follow the shared folder after the GUI completes its first update and verifies the definitions. Retry mail scans interrupted by an update.

Without the GUI, run the following in a regular PowerShell session. If a scan holds the lock, retry when the scan finishes.

~~~powershell
$db = Join-Path $env:LOCALAPPDATA "ClamAV\database"
New-Item -ItemType Directory -Force $db -ErrorAction Stop | Out-Null
$path = Join-Path (Split-Path $db) "freshclam.lock"
$lock = [IO.File]::Open($path, 'OpenOrCreate', 'ReadWrite', 'ReadWrite')
try {
    $lock.Lock(0, 1)
    $conf = Join-Path $db "mail-freshclam.conf"
    if (!(Test-Path -LiteralPath $conf)) { "DatabaseMirror database.clamav.net" | Out-File -Encoding ascii -NoClobber -ErrorAction Stop $conf }
    & "$env:ProgramFiles\ClamAV\freshclam.exe" "--config-file=$conf" "--datadir=$db"
    if ($LASTEXITCODE -ne 0) { throw "FreshClam exit $LASTEXITCODE" }
} finally {
    $lock.Dispose()
}
~~~

Repeat these commands to refresh definitions. Scanning continues with older definitions and Settings shows a warning after three days. Install the XPI and check the connection in Settings. Windows starts clamscan for each message. Folder scans take longer because each process loads its own definitions. No daemon service or helper registration is required. The supported configuration uses the standard local installation directories and their default access controls. Windows ARM64, 32-bit Thunderbird and other Thunderbird major versions are outside this build’s scope.

Install an update over the existing XPI to retain settings and history. Remove the extension in Add-ons Manager. Python, ClamAV and the per-user FreshClam configuration and database remain installed.

## Build and install the XPI

No additional Python or npm packages are needed:

```bash
python3 -B scripts/build_direct_mail_check.py
```

Install the shared `dist/clam-mail-check-direct-0.30.6.xpi` through Thunderbird's Add-ons Manager → gear menu → Install Add-on From File. The Experiment API requires full access to Thunderbird and the computer. Existing confirmations for quarantine and permanent deletion remain.

Open Settings and choose Check connection again. Start with a small manual folder scan. Automatic scanning is disabled for a new installation; select accounts only after checking results.

The integrated scanner retains a healthy connection for about five seconds between bursts, then closes it. Definitions and the private runtime directory remain in use during this short idle period. Failed connections are discarded instead of reused.

## Update and remove

Install the newer XPI **over the existing extension without removing it first**. The add-on ID, settings, history, review notes and interrupted-work data are retained; the integrated scanner updates with the XPI.

Version 0.20.0a13 changes the storage format for history and resume checkpoints. Existing data is backed up inside the profile before migration; migration stops if the backup fails. Installing 0.20.0a12 or earlier over this version is not a supported downgrade. Returning to an older version requires restoring the pre-migration backup.

Remove the extension through Thunderbird's Add-ons Manager. Normal extension settings/history may be lost. Messages, accounts, Python, ClamAV, definitions, FreshClam configurations and any older helpers remain. A migration backup, if previously created inside the profile, also remains and is not restored or erased automatically.

## Results and privacy

Encrypted content, scan limits, missing software and communication failures are reported as incomplete or failed, never as a clean scan. A previous malware detection is retained when a rescan fails. A clean result does not guarantee safety.

Review changes and manual quarantine are disabled while scanning or deletion is in progress, with an explanation in the results view. Automatic row reordering preserves keyboard focus; if the target disappears, focus moves to the results summary. Invalid scan settings remain in the form with field-specific correction messages. Unsaved values are not applied to scanning. Apply settings with Save at the bottom of Settings, or use Discard changes. Draft values are retained when switching tabs.

For bulk permanent deletion, the dialog opens immediately and shows how many messages have been verified. You can cancel during verification; no messages are deleted at this stage. Once verification finishes, the same dialog displays the targets for final confirmation.

When an operation cannot be completed, a dialog explains the reason and the next step. After closing it, you can review the notice in the originating tab until the page is closed. Partial batch failures explicitly state that successful operations have already taken effect. Routine progress and completion messages use one shared notice, normally at the bottom, moving to the top if it would cover keyboard focus. Settings save feedback appears in the save bar at the bottom of Settings. Field validation remains beside the field; ongoing scan progress, connection state, and saved file locations stay in their functional sections. Errors are not duplicated in floating notices. Refresh failures show a reload notice. Automatic scan results do not open unexpected dialogs.

Toolbar rendering is independent of mail admission, scanning and storage. A hidden main window does not make those operations wait for a paint. Each toolbar property has at most one pending update, and subsequent changes are coalesced to the latest value.

Desktop notifications are submitted independently of scanning. Slow notification responses cannot hold later inspections or folder completion. Identical in-flight results are not submitted twice, and failures are not treated as delivered notices. Late responses cannot overwrite the delivery state of a newer result; relevant failures are shown in the status area.

Incoming message lists are fetched independently per notification. Accepted messages can be scanned while another list is pending. Failed listing or saving retains the unaccepted remainder for periodic retries.

Move notifications also fetch their lists independently. Later metadata is retained for replay when an earlier notification arrives late, and contents are verified before updating locations. Temporary retention is limited to 60 seconds, 1,000 notifications, and 100,000 headers. Unverifiable moves leave the location unconfirmed and show an issue in the status area.

Folder-resume checkpoint verification and post-move history verification each wait at most 10 seconds. Unverified messages remain eligible for scanning, and an unverified move does not transfer a verdict. Stopping folder enumeration cancels its pending waits. Late replies cannot change a newer job's progress or a history entry's location.

Automatic quarantine runs separately from scanning, one message at a time, with a 60-second deadline per attempt. Detection alerts and later scans continue while it waits. If completion cannot be confirmed, check both folders in Thunderbird; no automatic repeat move is attempted. Quarantine receipt identity checks wait at most 10 seconds, then fall back to normal scanning. Late replies cannot remove or overwrite newer results.

Active and queued automatic quarantine tasks are retained independently of history. History rotation or clearing the overflow summary does not cancel them. The visible limits remain 1,000 history records and 20 overflow details; task ownership is released on completion or cancellation. If a task fails after its detail has rotated out, an issue is still shown in the status area.

Automatic carry-forward checks for a previous acknowledgement wait at most 10 seconds. If the message contents cannot be verified in time, the result requires review again and later inspections continue. Late responses cannot replace a later human decision.

Message bodies and attachments are passed only to local scanner processes and are not stored in history. Temporary scan files are cleaned at scanner shutdown. Sender, subject, detection names, review dates and previously entered review notes are stored in Thunderbird's local extension storage. The extension sends no messages, results or usage telemetry to an external service. FreshClam's separate definition downloads require network access.

## Tests

Use disposable profiles and synthetic messages, never your normal profile or real mail:

```bash
node --test tests/*.test.mjs
python3 -B -m unittest discover -s tests
python3 -B scripts/smoke_direct_mail_check.py
```

The legacy Linux GUI launcher test is skipped on macOS. OS-specific validation and remaining limitations are listed in the [runtime notes](experiments/direct-runtime/README.md). Source and release publication require a separate user instruction.

Draft folders are excluded from automatic new-mail scanning, using Thunderbird’s draft-folder attribute rather than their names. Explicit message and folder scans remain available. Other folder types remain eligible for automatic scanning, and existing history is retained.

## Recovering from startup storage errors

If initialization fails, check available storage space and access, then use Check connection again in Settings to retry. Scanning and settings changes remain blocked until recovery. If saving a new folder scan fails, the previous scan progress and resume checkpoints are retained.

If incoming reception cannot be saved, the failed message and remaining reception are retained in memory and retried every ten seconds. Later deliveries and manual scans can continue. Keep Thunderbird open until the pending-reception notice clears: unsaved reception cannot be restored if Thunderbird exits before storage recovers.

## Moving messages

Ordinary move events update the location of existing history after verifying the message contents. Verdicts and review notes are retained. Subsequent incoming notifications for the updated message do not add another history entry. Moves during scanning do not restore stale location information. Unreadable or ambiguous matches are not automatically linked, and copies remain separate messages. Duplicate histories created by earlier versions are not automatically deleted or merged.

Incoming mail filtered from a monitored account into Local Folders is scanned at its destination. Only the receiving account needs to be selected. When an incoming receipt has a stale location and exactly one candidate matches its envelope across that account and Local Folders, automatic inspection scans that candidate. The original row shows the candidate verdict, original folder and mismatch reasons. A clean verdict clears the attention count for that row. A detected candidate can be quarantined or permanently deleted after verification. It is never automatically quarantined based on the original receipt. Missing, ambiguous and uninspected targets remain visible. Eligible unreviewed location mismatches from older builds are revisited after current work, respecting account and idle settings.

When Delete permanently, Rescan, or Open cannot identify a target, choose **Find this message again**. A unique content match updates the recorded folder. You can also scan a candidate in its displayed folder as a separate result, or exclude the missing message from this operation. Permanent deletion requires a final confirmation showing the actual targets and count.

In Results, filter by Needs attention and choose **Find messages needing attention** to search across all matching pages. Scan all single candidates in one step. Expand a group to select its original records, or open **Candidate scan on record** to view only the separate scan results.

Incoming intake retains at most 128 active/pending notifications, 256 messages per page, and approximately four million serialized characters in total. If the limit is reached, the Results tab retains a reinspection notice. Manually inspect inboxes and filter destination folders in accounts that had automatic inspection enabled, then dismiss the notice. Excess notifications do not become successful scan results. Retained notifications recover in batches of four. Intake that could not be saved cannot be recovered after Thunderbird exits.

The Add-ons Manager settings entry opens the same Settings tab. Source conventions are defined by `.editorconfig` and the development section of `README.md`. Run `python3 -B scripts/check_source.py` for dependency-free syntax checks; no ESLint or Prettier dependency has been introduced.

An optional Settings checkbox prioritizes typing in the compose window. Scanning can start after 30 seconds without computer input there, or while reading mail or using another application. It is off by default and uses the standard `idle` permission; it does not collect typed keys or text. Incoming receipts are stored independently of the 1,000-result history and survive restart. The Results summary includes the waiting count for received messages and queued history without double counting. Input resuming in the compose window before body retrieval postpones that read. Already acquired content can finish scanning. Copies sharing a Message-ID are tracked separately. If the original cannot be identified, the result includes the reason. Manual inspections remain available. A missing delivery event leaves no receipt. A folder scan can cover messages still present in the receiving and filter destination folders. Continuous typing in the compose window can leave messages uninspected; the Results tab shows this waiting state. Turn the option off to resume immediately. If the focused window type is unknown, automatic reads wait for confirmed computer inactivity. This does not suspend Thunderbird's own receiving/filtering/indexing, and improvement to Mozc typing latency needs comparison on the actual desktop.
