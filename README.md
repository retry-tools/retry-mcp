# Retry MCP

Failover for AI agents. Retry sits in front of the MCP servers your agent already uses: when a call fails, it works out
why and takes another route, to a backup tool or a backup model. It never repeats a call that might act twice.

```json
{ "mcpServers": { "retry": { "command": "npx", "args": ["-y", "@retry-tools/retry-mcp"] } } }
```

That's all it needs. Node 20.18 or later. No account, and Retry never asks for a wallet or a private key.

| Setting (all optional) | |
|---|---|
| `ANTHROPIC_API_KEY` | lets `ask` try your own Claude models before it offers a paid backup |
| `RETRY_CONFIG` | for rerouting your own tools: path to your `retry.json` (default: `retry.json` in the working folder, if there is one) |
| `RETRY_RECEIPTS` | where receipts are kept (default `~/.retry/receipts.jsonl`) |
| `RETRY_API_URL` | the API that offers paid backups (default `https://api.retry.tools`) |

## Tools

| | |
|---|---|
| Your tools | each one you list in `retry.json`, under the name you give it |
| `ask` | ask a model, with backups if it's down, declines or gives a bad answer. The last one is paid, over x402 |
| `receipts` | recent calls: what failed, what Retry changed, and whether that rescued it |

Remove the original servers from your agent's own config, or it may call them directly and skip Retry.

## retry.json

Only needed to reroute your own tools, or to choose the models yourself.

```json
{
  "servers": {
    "brave": { "command": "npx", "args": ["-y", "your-brave-search-mcp"], "env": ["BRAVE_API_KEY"] },
    "exa": { "command": "npx", "args": ["-y", "your-exa-search-mcp"], "env": ["EXA_API_KEY"] }
  },
  "tools": {
    "web_search": {
      "safeToRepeat": true,
      "routes": [
        { "server": "brave", "tool": "brave_web_search" },
        { "server": "exa", "tool": "search", "rename": { "query": "q" } }
      ]
    }
  },
  "models": ["claude-opus-5-6", "claude-sonnet-5-6"]
}
```

| Field | |
|---|---|
| `servers` | how to start each MCP server. `env` lists the *names* of variables to pass on, so keys stay out of the file. Local (stdio) servers only |
| `routes` | servers that can do the job, best first. `rename` maps the first route's argument names to this one's |
| `safeToRepeat` | `true` if running it twice is harmless, such as a search. Without it, Retry only reroutes a call that clearly never ran |
| `timeoutMs` | per route, default 20000. Many agents drop a call after 60 seconds, so keep routes x timeout below that |
| `models` | for `ask`, best first: Claude model IDs, then `retry/auto` for the paid backup. Leave `retry/auto` out to turn paid backups off |

## Paid backups

When no model of yours can answer, `ask` returns a price instead, as a standard [x402](https://x402.org) offer. Pay it with
whatever you like: any x402 wallet, client or paymaster that supports one of the options in the offer. Nothing is charged
until you do.

- **Clients that speak x402** see the offer in `structuredContent` and send the payment in `_meta["x402/payment"]`.
- **Other agents** can sign the offer with their own wallet tool and call `ask` again with the same prompt and the signed
  payment, in base64, as `payment`.

The answer comes back with the payment's receipt, including its transaction, in `_meta["x402/payment-response"]` and as text.

A payment is used once, for the prompt it was quoted for. If the reply is lost after paying, Retry stops and says so
instead of asking for another payment. The price covers the longest answer allowed, so short answers cost the same.

## Where your data goes

Retry runs on your machine. Tool calls go only to the servers you list, and `ask` sends your prompt to Anthropic when you
use your own Claude models. Receipts stay on your machine. They hold error messages, which can quote part of a call.

When those models fail, or you have none, `ask` sends your prompt to `api.retry.tools` to get a price, before you pay
anything. Retry doesn't store it, but passes it to the third-party AI and payment providers that pick the backup, set the
price and answer. Retry doesn't run the models itself. To keep prompts away from all of this, leave `retry/auto` out of
`models`.
