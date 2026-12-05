# Local Telegram Bot API

The local mode runs Telegram's official Bot API server on this computer and sends requests to `http://127.0.0.1:18082`. The bot and recipient stay the same. Telegram receives the video and stores it in the chat; the HTTP endpoint itself is accessible only from this computer.

Cloud uploads are limited to 50 MB. The official server in `--local` mode supports files up to 2000 MB. This lets `notify-telegram -f film.mp4` send an original MP4 without the compression used in cloud mode. Other video containers still go through the existing H.264/AAC conversion. `-d -f` always sends the original bytes as a document. Albums use the selected limit per file, with 2–10 files per album.

## Credentials

Sign in at <https://my.telegram.org>, open **API development tools**, and create an application. Store its `api_id` and `api_hash` in the project's `.env`, alongside the existing bot token and chat ID:

```dotenv
TELEGRAM_BOT_TOKEN=your_bot_token
TELEGRAM_CHAT_ID=your_chat_id
TELEGRAM_API_ID=your_numeric_api_id
TELEGRAM_API_HASH=your_api_hash
TELEGRAM_BOT_API_MODE=cloud
TELEGRAM_BOT_API_PORT=18082
```

`.env` is ignored by Git. Keep it private (`chmod 600 .env`). The launchd configuration contains no credentials: the Node runner reads `.env` on each start and passes only the API ID/hash to the server. Restart the service after changing credentials or the port.

## Install and start on macOS

From the repository directory, install Node dependencies, the C++ toolchain and build prerequisites:

```bash
npm install
xcode-select --install
brew install cmake openssl@3
npm run bot-api:install
```

Skip `xcode-select --install` if Command Line Tools are already installed. macOS includes `gperf`; the installer checks it and CMake before downloading anything. Installation builds the official source at revision `e3e9dd8e5b3d7ab8537cd5a10dc31d5ffa8f82d1`, including its pinned TDLib submodule, in a fresh system temporary directory. After a successful build, that directory is removed. A failed build is retained and its path printed for diagnosis. To update the server, review and change the revision in `scripts/install-local-bot-api.mjs`, then run the installer again and restart the service.

The installed executable is `.local-bot-api/bin/telegram-bot-api`; `.local-bot-api/build.json` records its source revisions. Both are local files ignored by Git. No Telegram source, compiled executable, database or downloaded media is part of the repository.

Choose one way to start the server:

```bash
# Persistent service: starts now and after login, restarts if it exits.
npm run bot-api -- service-install

# Alternatively, run manually in the background, without autostart.
npm run bot-api -- start
```

`service-install` uses the current absolute Node executable and repository path. If either moves, reinstall the service. Manual start must be stopped before installing the service. The macOS service label is `com.telegram-notifier.bot-api`; its plist is `~/Library/LaunchAgents/com.telegram-notifier.bot-api.plist`. It does not depend on `.zshrc`.

```bash
npm run bot-api -- status
```

Status shows the chosen mode, endpoint, listening state, runner/server PIDs and whether autostart is installed. It does not display credentials or token-bearing database paths. The server always binds `127.0.0.1`, with no LAN listener or published Docker port.

## Switch the bot to the local server

Start the server while `.env` still says `TELEGRAM_BOT_API_MODE=cloud`. Keep `lsof` on PATH so the CLI can verify that the managed server owns the listening port. Both `migrate` and `cloud` operate on the bot configured in the project's `.env`. If the shell supplies a different bot token, remove that override before switching modes. One-off sends can still select another bot through the environment.

To switch the project bot, run:

```bash
npm run bot-api -- migrate
npm run bot-api -- check
notify-telegram -f /absolute/path/to/film.mp4 "Original video"
```

`migrate` calls **logOut on the cloud API**, writes `TELEGRAM_BOT_API_MODE=local` into `.env`, and confirms the bot's identity through local `getMe`. After successful cloud `logOut`, Telegram prohibits cloud login for 10 minutes. During that period, use the local server. A timeout or lost reply from a mutation is an unknown outcome: inspect the server/chat before retrying migration or sending the file again.

The CLI, including text, files and albums, uses the configured endpoint. `get-chat-id.js` uses it too. Only that helper polls updates; sending and service management do not create another poller. Do not run two update pollers for the same bot.

## Control and download

```bash
npm run bot-api -- check
npm run bot-api -- stop
npm run bot-api -- start
npm run bot-api -- service-uninstall
```

`stop` unloads the service or stops the owned manual runner. `start` starts it again. `service-uninstall` removes autostart and stops the managed service. Binary, credentials, databases, logs and media remain on disk; none of these commands deletes useful local data. Before removing the project, preserve `.env` and `.local-bot-api/` if the bot will continue elsewhere.

The local `getFile` API returns an absolute path. Download through the project helper without exposing the token present in server directory names:

```bash
npm run bot-api -- download '<file_id>' /absolute/path/to/copy.mp4
shasum -a 256 /absolute/path/to/original.mp4 /absolute/path/to/copy.mp4
```

The destination must not already exist. The helper writes it with mode 600. `file_id` comes from the `video`/`document` object returned by the Bot API; programmatic callers can import `sendFile` from `notify-telegram.js` and call `await sendFile(path, { autoDetect: true, caption: "Original" })` to receive that object. The CLI prints the accepted `message_id` and media size.

To return to cloud mode, after the 10-minute cloud restriction has elapsed:

```bash
npm run bot-api -- cloud
npm run bot-api -- stop
```

`cloud` logs the bot out of the local server and updates `.env` to cloud mode. Cloud limits apply again. Do not simply turn the local server off while leaving the CLI configured for local mode.

## Network and diagnosis

The installer builds a native executable. On macOS, TDLib connects to Telegram through the host network and can use IPv6.

If the cloud API only works over IPv6, set `TELEGRAM_CLOUD_IP_FAMILY=6` in `.env`. This applies to cloud requests and migration only; local requests still use IPv4 loopback. Omit it on networks where normal address-family selection works, or use `4` for an IPv4-only route.

Private logs live in `.local-bot-api/logs/` and server data in `.local-bot-api/data/`. The directory permissions are 700 and log permissions 600. Server-generated paths and logs may contain the bot token; do not paste them without redaction. CLI errors redact the configured bot token/hash and recognizable bot-token directory names.

For a refusal, inspect status and service state:

```bash
npm run bot-api -- status
launchctl print gui/$(id -u)/com.telegram-notifier.bot-api
lsof -nP -iTCP:18082 -sTCP:LISTEN
```

`ECONNREFUSED` means nothing is listening at the configured loopback port. A successful `check` proves the bot is authorized and the native server reaches Telegram. Invalid mode, port or address-family values are rejected instead of silently selecting another endpoint.

## Verification

```bash
npm test
```

Tests cover endpoint selection, upload limits, rejection of invalid configuration, secret redaction, a large MP4 staying on its original path, and the manual server lifecycle. Lifecycle tests use a separate LaunchAgents directory through `TELEGRAM_BOT_API_LAUNCH_AGENTS`, fake API credentials and an ephemeral loopback port, so they do not control the installed service. They do not require a real bot token or contact Telegram.

To verify a live transfer, compare the size in the Bot API receipt with the original file, download the accepted file using its file ID, and compare the two SHA-256 digests.

## API used by the project

| API | Purpose |
| --- | --- |
| `getMe` | Confirm the bot's identity and server connectivity. |
| `logOut` | Move the bot between cloud and local servers. |
| `sendMessage` | Send a text notification. |
| `sendVideo` | Upload video with duration, frame size and streaming metadata. |
| `sendDocument` | Upload original bytes without video conversion. |
| `sendVoice`, `sendAudio` | Upload audio media. |
| `sendMediaGroup` | Send a 2–10-item album. |
| `getFile` | Obtain the local downloaded path for a file ID. |
| `getUpdates` | Used only by `get-chat-id.js` to identify the recipient. |

References: [official server source](https://github.com/tdlib/telegram-bot-api), [local server capabilities](https://core.telegram.org/bots/api#using-a-local-bot-api-server), [logOut semantics](https://core.telegram.org/bots/api#logout), [API key registration](https://core.telegram.org/api/obtaining_api_id).
