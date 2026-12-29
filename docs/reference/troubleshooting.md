# Troubleshooting

Common issues and fixes for Vault Intelligence.

## Performance

### Not using WebGPU for local Transformers.js embedding models

If

1.  you have installed Obsidian using flatpak (which usually means you are on Linux), and 
2.  you are using Transformers.js, and 
3.  you want to take full advantage of your GPU (via WebGPU), 

then you need to start Obsidian with the flags:

```bash
flatpak run md.obsidian.Obsidian --enable-unsafe-webgpu --enable-features=Vulkan
```

You can make this permanent by running this once:

```bash
# Ensure the configuration directory exists
mkdir -p ~/.var/app/md.obsidian.Obsidian/config/obsidian/

# Append your flags to the user-flags file
echo "--enable-unsafe-webgpu" >> ~/.var/app/md.obsidian.Obsidian/config/obsidian/user-flags.conf
echo "--enable-features=Vulkan" >> ~/.var/app/md.obsidian.Obsidian/config/obsidian/user-flags.conf
```

## API & connection issues

### "429 Too Many Requests"

This means you are hitting Google's rate limit (Tokens Per Minute or Requests Per Minute).

* **Cause:** Often happens during the initial vault index if you have many notes, or if your **Context Window Budget** is set very high (sending 1M tokens at once).
* **Fix 1:** Go to **Settings > Indexing & Search** and increase the **Indexing delay** to `1000ms` or higher.
* **Fix 2:** Lower your **Context window budget** to `100,000` tokens.
* **Note:** The plugin does not retry a rate limit behind your back. Google's own message is shown straight away, with a pointer back to this section, because a blind retry would usually fail again and only add seconds of silence.

### "Failed to fetch" or a connection error before the answer starts

* **Cause:** The request never reached Google, so there is no HTTP status to report. A VPN that dropped, a proxy or firewall that blocks `generativelanguage.googleapis.com`, or a network that changed interface mid-request all look the same from inside the plugin. On a network that advertises a broken IPv6 route, the first attempt can fail and a later one succeed.
* **What the plugin does:** With Gemini it makes up to four attempts to open the connection before showing this error, roughly seven to fourteen seconds in total, and pressing **Stop** cancels the pending request immediately. An Ollama or OpenAI-compatible endpoint is attempted once and fails at once; **Stop** cancels those requests too.
* **Fix 1:** Retry the question once the connection is back. If it clears, the cause was transient.
* **Fix 2:** If it repeats, check your VPN or proxy, then confirm the host answers outside Obsidian with `curl -s -o /dev/null -w "%{http_code}" https://generativelanguage.googleapis.com/`. Add the host to your allow-list if a firewall rejects it.
* **Note:** A drop after text has already appeared in the chat is still fatal. Gemini can only resume a long answer from a checkpoint the server issued, so an ordinary answer cannot be replayed without risking duplicated text.

### "Model not found"

* **Cause:** You might be trying to use a newer model (like `gemini-3-flash-preview`) that hasn't rolled out to your API key's region yet, or you have a typo in the model name.
* **Fix:** Check the [Gemini Models list](https://ai.google.dev/models) and ensure the model name in **Settings** exactly matches a valid model ID.

### "401 Unauthorized" or "404 Not Found" on a gateway or cloud server

* **Cause 1 (401):** The `Authorization: Bearer` header is missing, stale, or carries the wrong key. This applies to Ollama Cloud and any OpenAI-compatible gateway such as the Kilo Gateway.
* **Fix 1:** Re-link the key in the provider's API key field (**Ollama Cloud API key** or **Kilo API key**), or the matching headers editor, and press **Test connection**. These fields store the credential in the device keychain under a standard Obsidian secret id and send it as the `Authorization: Bearer` header automatically.
* **Cause 2 (404):** The endpoint URL or protocol does not match the server. Ollama speaks its native protocol (`/api/chat`), while OpenAI-compatible servers use `/chat/completions` under a `/v1` base.
* **Fix 2:** Point each connection at its own protocol: use the **Ollama endpoint** for Ollama and Ollama Cloud (`https://ollama.com`), and the **OpenAI-compatible endpoint** for the Kilo Gateway (`https://ai-gateway.kilo.ai/api/v1`), LM Studio, vLLM, and similar servers. See the [OpenAI-compatible endpoints guide](/docs/how-to/openai-compatible-endpoints) and the [Ollama guide](/docs/how-to/ollama).

---

## Search & quality issues

### "The agent says it can't find information, but I know I have a note on it."

* **Cause 1 (Search Strictness):** The **Minimum similarity score** might be too high.
  * **Fix:** Lower it to `0.4` or `0.35` in Settings.
* **Cause 2 (Indexing):** The note might not be indexed yet.
  * **Fix:** Toggle a small change in the note to force a re-index, or restart Obsidian to trigger a full vault scan.

### "The agent answers from general knowledge, not my notes."

* **Cause:** The agent might feel "confident" enough to answer without checking your vault.
* **Fix:** Be explicit. Ask _"Based on my notes..."_ or use the `@` mention feature to point it to specific folders.

---

## Debugging

If you are reporting a bug on GitHub, please provide logs:

1. Go to **Settings > Advanced**.
2. Set **Log level** to `Debug`.
3. Open the Developer Console (`Ctrl+Shift+I` on Windows/Linux, `Cmd+Opt+I` on Mac).
4. Perform the action that fails.
5. Copy the logs starting with `[VaultIntelligence]`.
