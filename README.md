# pi-hindsight-memory

Long-term memory for Pi. Imports your Pi, Codex, Claude Code and OpenCode sessions into [Hindsight](https://github.com/vectorize-io/hindsight) and gives Pi one search tool:

```js
memory_search({ query: "why did we pin Bun 1.4.4?" })
```

Results include the original transcript passages they came from. Nothing is added to the context unless the agent searches.

## Requirements

- Linux (x86-64 or ARM64) with Docker or Podman, or macOS on Apple Silicon with Docker Desktop
- Node.js 22.19+
- An OpenAI or OpenAI-compatible API key for memory extraction

## Set up

```sh
git clone https://github.com/zenworr/pi-hindsight-memory.git
cd pi-hindsight-memory
scripts/setup.sh
```

This starts a local test setup and imports nothing yet. Then follow the [setup guide](docs/SETUP-GUIDE.md) to add your API key, import your history and install the Pi extension.

Settings: `~/.config/pi-hindsight-memory/config.json` ([reference](docs/CONFIGURATION.md)).

## More

[Operations](docs/OPERATIONS.md) · [Security and privacy](docs/SECURITY.md) · [Remote deployment](docs/REMOTE-DEPLOYMENT.md) · [Architecture](docs/ARCHITECTURE.md) · [Testing](docs/TESTING.md)

## License

MIT
