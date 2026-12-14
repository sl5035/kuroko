# Getting your keys

Kuroko runs on API keys of your own: one for a model that answers and one for speech-to-text. Each provider bills you for what Kuroko sends it. No model runs on your Mac, and Kuroko calls no provider you hold no key for.

## What each key serves

| What | Chosen in Settings under | Keys that serve it |
|---|---|---|
| The answer to a question | Models, Fast answers (`answer.fast`) | OpenAI or Anthropic |
| The deeper search that can follow it | Models, Deep answers (`answer.deep`) | OpenAI only |
| The check of each line, and judging the other side's questions | Models, Classifying (`classify`) | OpenAI or Anthropic |
| Reading each excerpt once for search | Models, Reading for search (`extract`) | OpenAI or Anthropic |
| Search by meaning | Models, Embedding (`embed`) | OpenAI only: Anthropic has no embedding model |
| A meeting's transcript | General, Speech-to-text provider (`stt.provider`) | Deepgram or AssemblyAI |

- **OpenAI alone serves every model role.** With both model keys, OpenAI serves each role you have not given to Anthropic.
- **Anthropic alone** answers, checks lines and reads for search. Search then goes by keyword only, and no deeper search runs.
- **With no model key,** a plain question about one issue's owner, state or due date is still answered from its tracker's record. Any other answer ends as Failed.
- **For speech-to-text,** Automatic uses AssemblyAI when its key is saved, and Deepgram otherwise. With neither, no meeting starts.
- **Run for real so far:** OpenAI and Deepgram. Anthropic and AssemblyAI are written from their documentation.

[using-kuroko.md](../using-kuroko.md#models) names the models each key gets by default.

## Where each key is made

The setup guide's Keys step has a button that opens each of these pages. OpenAI, Anthropic and Deepgram show a new key only once: copy it then.

| Provider | Page | There |
|---|---|---|
| OpenAI | <https://platform.openai.com/api-keys> | Create a new secret key. |
| Anthropic | <https://platform.claude.com/keys/api-keys> | In the Claude Console, press **Create key**. |
| Deepgram | <https://console.deepgram.com> | Choose the project, then **Settings**, **API Keys** and **Create a New API Key**. |
| AssemblyAI | <https://www.assemblyai.com/dashboard/home> | In the sidebar, **Workspace > Manage > API Keys**, then **Create New API Key**. |

## Where Kuroko keeps a key

- **In the app,** save each key in the setup guide's Keys step or in Settings, Keys. Kuroko keeps it in `vault.json` in its data folder, sealed with a key macOS keeps in your Keychain, and never shows it again. A key the app cannot use is not saved, and its row says why. Settings also says under each key what to switch on at that provider so that what Kuroko sends is not used for training.
- **On the command line,** a core the app did not start reads `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `DEEPGRAM_API_KEY` and `ASSEMBLYAI_API_KEY` from its environment, and keeps them in memory only ([command-line.md](../command-line.md#keys-without-the-app)).

## What Kuroko spends

What Kuroko starts by itself is capped at $5 in any 24 hours: embedding your sources, reading them for search, judging the other side's questions and preparing suggestions, and the deeper search. Answers you ask for are still given at the cap, with no deeper search, and listening never stops for it, so what they cost can go past it. Settings, Usage shows the count, at the providers' list prices, which is not your bill. No window changes the cap: `pnpm kuroko settings set cost.dailyCapUsd 10` raises it to $10, and it takes any value from 0 to 1,000. For the installed app, add `--home` naming its data folder. [using-kuroko.md](../using-kuroko.md#settings) says what stops at the cap.

Read from the providers' own pages on 2026-12-14: <https://help.openai.com/en/articles/4936850-where-do-i-find-my-openai-api-key>, <https://platform.claude.com/docs/en/get-api-key>, <https://developers.deepgram.com/docs/create-additional-api-keys> and <https://assemblyai.com/docs/faq/how-to-get-your-api-key>.
