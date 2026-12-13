<p align="center">
  <img src="apps/desktop/renderer/public/pi-pa.png" width="104" height="104" alt="Pi Pa logo">
</p>

<h1 align="center">Pi Pa</h1>

<p align="center">
  A desktop workspace for <a href="https://github.com/earendil-works/pi">Pi</a>.<br>
  Open a folder, talk through a task, and get to work in the same chat.
</p>

<p align="center">
  <a href="adr/ADR-031.md"><img src="https://img.shields.io/badge/runtime-Pi_SDK-587A62" alt="Pi SDK agent runtime"></a>
  <a href="docs/11-packaging.md"><img src="https://img.shields.io/badge/desktop-Electron-414A59" alt="Electron desktop app"></a>
  <a href="docs/02-architecture.md"><img src="https://img.shields.io/badge/storage-local_SQLite-414A59" alt="Local SQLite storage"></a>
</p>

<p align="center">
  <a href="#features">Features</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#development">Development</a> ·
  <a href="#support-pi-pa">Donate</a>
</p>

**Pi Pa wraps the standard Pi SDK in a desktop workspace and keeps project state local.** Chat stays in the center. Projects and sessions are on the left, while files, Git diff, and the shared browser are on the right. Collapse either sidebar when you want more room for the conversation.

![Pi Pa in dark mode with a chat list, a Pi conversation, and a source file preview](docs/images/pi-pa-workspace-dark.png)

*Desktop demo with a sample project and a response from a local test provider.*

## Features

| What you can do | How it works |
| --- | --- |
| **Talk through a task, then start working** | In **Ask**, Pi can read and search within the permissions you grant. Switch to **Work** to use tools that can make changes in the same chat. |
| **Give Pi context** | Attach a file with `@`, paste an image, or add a note from a shared browser tab. View files and Git diffs beside the chat. |
| **Look at a site together** | Browse in an embedded Electron tab and let Pi view or interact with the page according to the agent's permissions. |
| **Repeat a workflow** | Save instructions and tools in an agent revision. Build a workflow from Pi steps, checks, and manual approvals. |

<details>
<summary>Workflow editor in dark mode</summary>

![The Pi Pa workflow editor in dark mode with a graph of steps and a node inspector](docs/images/pi-pa-workflow-dark.png)

*Desktop demo with a built-in example workflow.*

</details>

## Quick start

[Download Pi Pa for Windows, macOS or Linux](https://github.com/IlyaNavodkin/Navodkin.Ai.Pi.PiPa/releases/latest). Extract the archive for your platform before launching the app.

**Windows.** Run [`launch.cmd`](launch.cmd) from the repository folder. It opens the latest verified local build, or starts the app from source if a build is unavailable. Running from source requires Node.js **22.19 or later**, npm, and an internet connection to install dependencies the first time.

```powershell
.\launch.cmd --source
```

Choose **New project → Open folder**. Configure a model provider and credentials in Pi to get responses. If you have the portable Windows build, extract the full archive and run `pi-pa.exe`. The build includes the Pi SDK.

To change the interface language, open **Settings → General** and select English or Russian. Pi Pa saves the choice in your local profile and restores it after restarts and updates that reuse that profile.

[Getting started and running without API keys](START-HERE.md) · [Packaging for Windows, macOS, and Linux](docs/11-packaging.md)

### Message context

Type `@` to pick a project text file, or press **Ctrl+V** to paste an image. Each message can include up to four text snapshots of 12,000 characters each and one image up to 16 MiB before conversion. Pi receives the image as a PNG and needs a vision-capable model to use it. Attachments are saved in chat history. [Workspace guide](docs/22-r9-workspace.md)

## Architecture

The standard **Pi SDK** runs the agent loop, manages model context, and talks to the model provider. **Pi Pa** adds the desktop workspace, access controls, and local state through a single **Core**.

```mermaid
flowchart LR
    Desktop["Pi Pa Desktop<br/>Electron · React · Mantine"]
    Core["Pi Pa Core<br/>chats · permissions · workflows"]
    DB[("Local SQLite<br/>Pi Pa state")]
    Worker["Pi worker<br/>standard Pi SDK AgentSession"]
    Provider["Model provider<br/>configured in Pi"]

    Desktop <-->|IPC| Core
    Core --- DB
    Core <-->|Pi adapter| Worker
    Worker <-->|API| Provider
```

| Layer | Responsibility |
| --- | --- |
| [**Desktop**](apps/desktop) | Renders the workspace. The Electron main process owns the live browser tabs. |
| [**Core**](packages/core) | Tracks project chats, queued turns, revisions, and workflow runs. It checks permissions and stores application state in SQLite. |
| [**Pi adapter**](packages/pi-adapter) and [**worker**](packages/pi-worker) | Connect Core to the standard Pi SDK's `AgentSession`. Pi runs each turn and maintains its transcripts. |

Project files stay in the folder you open. You choose the model provider in Pi. The source and architecture decisions describe component boundaries, permissions, and where each layer stores data.

[Architecture and data ownership](docs/02-architecture.md) · [Pi SDK decision](adr/ADR-031.md) · [Access model](adr/ADR-038.md)

## Development

Run these commands in PowerShell from the repository root.

| Command | What it does |
| --- | --- |
| `npm.cmd ci` | Install dependencies from the lockfile. |
| `npm.cmd run dev:ui` | Start the [UI preview](http://127.0.0.1:5173/) with example data and live updates as you edit. |
| `npm.cmd run build` | Build TypeScript and the Electron interface. |
| `npm.cmd run test:offline` | Run checks without an external model provider. |
| `npm.cmd run verify` | Rebuild the app and run Core and Electron checks on Windows. |
| [`.\build.cmd`](build.cmd) | Build and verify the portable Windows package. Requires MSVC and the Windows SDK. |

Use `.\launch.cmd --source` to check the live chat, shared browser, and window controls in Electron. Run `npm run bundle` to build a package on the target operating system.

[Requirements](docs/01-product.md) · [Acceptance criteria](docs/09-delivery.md) · [Development guidelines](AGENTS.md) · [Changelog](CHANGELOG.md)

[Shared browser](docs/04-browser.md) · [Agents](docs/28-agent-chats.md) · [Workflows](docs/29-workflow-studio.md) · [Releases and profile backups](docs/11-packaging.md)

## License

Pi Pa is licensed under the [GNU Affero General Public License v3.0 only](LICENSE). See [third-party notices](THIRD_PARTY_NOTICES.md) for included components.

## Support Pi Pa

If Pi Pa helps you get work done, you can support development with a donation. Thank you!

| Network | Wallet address |
| --- | --- |
| **TRON** | `TFhpdteqaTrMnkZBXqEY48cMCfavv9W7AZ` |
| **Bitcoin** | `bc1q5u0sudyspxjk2hgxatq2fu8s5grrk7zawgl0pd` |
| **Solana** | `45HeACWvcKj21Fwo7QvZg8eLAKzjLUzxRJzWyx67ksAj` |
| **Ethereum** | `0xBc0c17a339f423bC2835cA709007f8eE298F6439` |

Please check the network and the full address before sending.
