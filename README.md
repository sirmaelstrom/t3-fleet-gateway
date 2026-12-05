# t3-fleet-gateway

Let hosted AI agents hand coding work to your own T3 Code servers over MCP, with OAuth and a durable job ledger.

## Requirements

- Node.js `24.22.1` or later `24.x`, or `26.12.1` or newer (required for upstream TLS trust updates).

## Quickstart

```sh
npm install
npm run check
node bin/t3-fleet-gateway.js --help
```

Copy `config.example.json` to configure your hosts and projects, enroll each host with `hosts enroll`, and start the gateway with `npm start`.

## License

MIT
