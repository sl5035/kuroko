import fs from "node:fs"
import path from "node:path"
import { priceListOf } from "../src/models/priceList"

const LIST_FILE = path.resolve(import.meta.dirname, "../src/models/prices.generated.json")
const USAGE = `usage: pnpm prices <file> <commit> <day>

  Writes packages/core/src/models/prices.generated.json from <file>, a copy of LiteLLM's model_prices_and_context_window.json
  at <commit> of https://github.com/BerriAI/litellm, read on <day> (YYYY-MM-DD, in UTC). It fetches nothing. To download a copy:
  curl -fsSL -o <file> https://raw.githubusercontent.com/BerriAI/litellm/<commit>/model_prices_and_context_window.json
`

const [file, commit, readOn, ...rest] = process.argv.slice(2)
if (file === undefined || commit === undefined || readOn === undefined || rest.length > 0) {
  process.stderr.write(USAGE)
  process.exitCode = 2
} else {
  const source = `https://github.com/BerriAI/litellm/blob/${commit}/model_prices_and_context_window.json`
  const list = priceListOf(JSON.parse(fs.readFileSync(file, "utf8")), { source, commit, readOn })
  fs.writeFileSync(LIST_FILE, `${JSON.stringify(list, null, 2)}\n`)
  for (const [provider, models] of Object.entries(list.models)) process.stdout.write(`${provider}: ${Object.keys(models).length} models\n`)
}
