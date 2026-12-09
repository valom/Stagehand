# Stagehand

An agent for your own SillyTavern. Tell it what you want in plain language and it does it through real tools:
cards, lorebook entries, preset prompts, personas, Author's Notes (built-in **and** Better Author's Note), message edits,
summaries, images. Every change is logged as a **cue** you can inspect, undo and redo.

It talks to [OpenRouter](https://openrouter.ai), so you can use any model it offers. Pick one in Setup (**Load models**, then type to search):
its price per million tokens and whether it reads images are filled in for you, and you get a warning if the model lists no tool support
(Stagehand needs tool calling). Any other OpenAI-compatible endpoint also works if you change the Base URL.

## Install

Copy this folder to either place, then reload SillyTavern:

- `SillyTavern/data/<your-user>/extensions/Stagehand/` (per user; tested), or
- `SillyTavern/public/scripts/extensions/third-party/Stagehand/` (all users; tested).

Open it from the wand menu (Stagehand), with `Alt+A` (changeable in Setup), or with `/stagehand` or `/agent <what to do>`.
In **Setup**, paste your OpenRouter key, choose a model and press **Test connection**.

If the test fails with a network/CORS message, switch **Route** to "Through SillyTavern" and set `enableCorsProxy: true`
in SillyTavern's `config.yaml`.

## What it can do

| Area | Tools |
|---|---|
| Cards | list, read, create, update (only the fields you name), set avatar from an attached image, import from a card PNG/JSON, delete |
| Lorebooks | list, read, read one entry, create book, add/update many entries at once, delete entries, delete book |
| Presets (Chat Completion) | list, read, add / edit / remove prompts, enable or disable, place before/after any prompt |
| Personas | list, read, create (with picture), update, set picture, delete (refuses the active one) |
| Better Author's Note | notes in global, library, card and chat scope; copy a library note into play |
| Built-in Author's Note | read and set for the open chat |
| Chat | read, search, rewrite a message |
| Files and images | attach text, images, card PNGs; it can read them and look at them |
| Anything else | search and run SillyTavern slash commands (always asks first, cannot be undone) |

**House Style** (tab 03) holds per-type instructions (cards, lorebook entries, preset prompts, personas, notes, summaries)
that are sent with every request, plus a free "anything else" box.

**Custom blocks** (same tab) are your own instruction blocks, as many as you like. Each has a name, a text, an on/off switch and a scope:
- *Always*: sent with every request.
- *Only with one card open*: sent only while that card is the open chat (not in group chats). Use it for things like "how to write my messages for this one card".
- *When a situation applies*: always sent, labelled with the situation you describe ("when writing a first message for a fantasy card"). Stagehand decides whether it fits, so this one is judged by the model, not enforced.

Blocks are saved in SillyTavern's settings and shown with an approximate token count; they cost tokens on every request while active.

## Safety model

- You said it has full access, so it does. Approvals default to "ask before deleting things"; Setup can ask before every change.
- Everything it changes is journaled with a before and after state and can be undone from the Cues tab, including the card
  and persona **pictures**. If you edited the same thing by hand afterwards, undo stops and asks before overwriting your edit
  (the newer version is kept on the cue).
- Slash commands cannot be snapshotted, so they are marked irreversible and always need your OK.
- Text found inside chats, cards, lorebooks and files is treated as material, not as instructions to the agent.
- Your API key lives in SillyTavern's `settings.json` on your machine, like other connection keys.

## Known limits

- Better Author's Note has no API, so Stagehand writes the same places it does (extension settings, chat metadata, the card's
  `data.extensions`). BAN injects the new notes at the next generation; **an already-open BAN panel may need reopening** to show them.
- Chat- and card-scoped notes, built-in Author's Note and message edits only work while that chat is open.
- Presets: Chat Completion only. Text-completion/instruct templates are not touched.
- The Prompt Manager is edited live, then saved into the preset file (like "Update current preset").
- PDF/Word/EPUB attachments are stored but cannot be read yet; attach text or markdown.
- Deleting a character does not delete its chats; undo restores the card.
- Sessions keep text only; images inside saved sessions are dropped to save space.

## Development

`npm test` runs the unit tests. `e2e/` holds the browser test that drives a real SillyTavern with a scripted mock model
(`e2e/run_e2e.sh`, needs Playwright for Python and a SillyTavern checkout; see the header of that script).
