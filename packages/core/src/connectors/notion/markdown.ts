import { notionId } from "./names"

// A page as Notion writes it at `markdown_version=v2` is Markdown with tags of Notion's own. Each tag Notion names becomes
// text, and any other goes while the text between a pair stays, so that no markup reaches what is stored.

/** A tag that closes itself, or a pair and what lies between; a tag never closed is no tag, and what follows it stays. */
interface Element {
  name: string
  attributes: ReadonlyMap<string, string>
  children: Node[]
  closed: boolean
}
type Node = string | Element
type NameOf = (id: string) => string | null

// Where something other than text may begin: a fence at the start of a line, an escaped `<`, a tag, an image.
const OPENING = /^[ \t]*(?:```|~~~)|\\<|<|!\[/
// A name is a letter, then letters, digits, `-` or `_`; its attributes are in double quotes, which may hold `>`.
const TAG = /<(?:\/(?<closing>[A-Za-z][\w-]*)\s*|(?<name>[A-Za-z][\w-]*)(?<attributes>(?:\s+[A-Za-z][\w-]*="[^"]*")*)\s*(?<empty>\/?))>/
const ATTRIBUTE = /([A-Za-z][\w-]*)="([^"]*)"/g
// Three or more backticks or tildes; a line of backticks whose info string holds another is text.
const FENCE = /[ \t]*(?:(`{3,})[^`\n]*|(~{3,})[^\n]*)(?=\n|$)/
// The address is signed and lasts an hour: it is never kept. As Markdown allows, the caption may hold a pair of brackets
// and the address a pair of parentheses, and nothing else of either: a line that only looks like images is read once.
const IMAGE = /!\[((?:[^[\]\n]|\[[^[\]\n]*\])*)\]\((?:[^()\s]|\([^()\s]*\))*\)/
const PIPE_ROW = /[ \t]*\|/
// What lies between these tags is copied as written, up to the closing tag: Notion escapes nothing in it.
const LITERAL: ReadonlySet<string> = new Set(["code", "mention"])
// What the address of a mentioned person begins with; their id follows, dashed.
const PERSON = "user://"
// What the address of a database's data source begins with; its id follows, dashed.
const DATA_SOURCE = "collection://"
// A synced block shown from its original elsewhere: nothing in it lies under the page that shows it.
const REFERENCE = "synced-block-reference"
// Deeper than any page is written, and shallow enough that its text is never read past the end of the stack.
const DEEPEST = 256
// The containers whose tags go, while their title and children stay.
const CONTAINERS: ReadonlySet<string> = new Set([
  "p",
  "quote",
  "callout",
  "toggle",
  "columns",
  "column",
  "tabs",
  "tab",
  "mail",
  "synced-block",
  "synced-block-reference"
])
// Maps, where a plain record would answer to a tag named `constructor` too.
const HEADINGS: ReadonlyMap<string, number> = new Map([
  ["h1", 1],
  ["h2", 2],
  ["h3", 3],
  ["h4", 4]
])
// A subpage, a database and a folder are each read apart: the page that holds one says only what it is and its title.
const KINDS: ReadonlyMap<string, string> = new Map([
  ["page", "Subpage"],
  ["database", "Database"],
  ["folder", "Folder"]
])
const SECTIONS: ReadonlyMap<string, string> = new Map([
  ["meeting-notes-section-summary", "Summary"],
  ["meeting-notes-section-notes", "Notes"]
])
const MEDIA: ReadonlyMap<string, string> = new Map([
  ["image", "image"],
  ["file", "file"],
  ["pdf", "file"],
  ["audio", "file"],
  ["video", "file"]
])

/** The text Kuroko stores of a page's Markdown; `nameOf` names a mentioned person by their id, null where it cannot. */
export function plainText(markdown: string, nameOf: NameOf): string {
  return textOf(parse(markdown), nameOf)
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}

/** What a page shows lying under it: its subpages, and the data sources of its databases, each by its id once in the order shown. */
export interface PageChildren {
  pages: string[]
  dataSources: string[]
}

/**
 * What lies under a page by its Markdown; null where the tag of a subpage or a database names no id, so that the page
 * fails rather than seem to hold nothing.
 */
export function childrenOf(markdown: string): PageChildren | null {
  const elements = elementsOf(parse(markdown), REFERENCE)
  const pages = idsOf(elements, "page", (attributes) => linkedPage(attributes.get("url") ?? ""))
  const dataSources = idsOf(elements, "database", (attributes) => dataSourceOf(attributes.get("data-source-url") ?? ""))
  return pages === null || dataSources === null ? null : { pages, dataSources }
}

/** The people a page's Markdown mentions, each by their id once in the order mentioned. */
export function mentionedUsers(markdown: string): string[] {
  // A mention never closed is no tag, and the text names nobody by it.
  const ids = elementsOf(parse(markdown), null)
    .filter((element) => element.closed && element.name === "mention")
    .map(({ attributes }) => attributes.get("url") ?? "")
    .map((url) => (url.startsWith(PERSON) ? notionId(url.slice(PERSON.length)) : null))
  return [...new Set(ids.filter((id) => id !== null))]
}

/** The text's elements, and the text around them as it is to be kept. */
function parse(markdown: string): Node[] {
  const root: Element = { name: "", attributes: new Map(), children: [], closed: true }
  const open = [root]
  const openings = new RegExp(OPENING, "gm")
  const inPipeRow = pipeRows(markdown)
  let at = 0
  while (at < markdown.length) {
    const top = open.at(-1) ?? root
    openings.lastIndex = at
    const start = openings.exec(markdown)?.index ?? markdown.length
    if (start > at) top.children.push(markdown.slice(at, start))
    if (start === markdown.length) break
    const fence = start === 0 || markdown[start - 1] === "\n" ? fenceEnd(markdown, start) : null
    const tag = markdown[start] === "<" ? matchAt(TAG, markdown, start) : null
    const image = markdown[start] === "!" ? matchAt(IMAGE, markdown, start) : null
    if (fence !== null) {
      top.children.push(markdown.slice(start, fence))
      at = fence
    } else if (markdown.startsWith("\\<", start)) {
      top.children.push("<")
      at = start + 2
    } else if (tag?.groups?.closing !== undefined) {
      const closing = tag.groups.closing
      const element = open.findLast((candidate) => candidate.name === closing)
      if (element !== undefined) {
        element.closed = true
        open.length = open.indexOf(element)
      }
      at = start + tag[0].length
    } else if (tag !== null) {
      const { name = "", attributes = "", empty } = tag.groups ?? {}
      at = start + tag[0].length
      // A row of a table written with pipes is one line, so a break in one of its cells is a space.
      if (name === "br" && inPipeRow(start)) {
        top.children.push(" ")
        continue
      }
      const element: Element = { name, attributes: attributesOf(attributes), children: [], closed: empty === "/" }
      const end = element.closed || !LITERAL.has(name) ? -1 : markdown.indexOf(`</${name}>`, at)
      if (end >= 0) {
        element.children.push(markdown.slice(at, end))
        element.closed = true
        at = end + `</${name}>`.length
      }
      top.children.push(element)
      // Past the deepest, a tag opens nothing: its text stays where it was, and a subpage's address is still read.
      if (!element.closed && open.length <= DEEPEST) open.push(element)
    } else if (image !== null) {
      top.children.push({ name: "image", attributes: new Map(), children: parse(image[1] ?? ""), closed: true })
      at = start + image[0].length
    } else {
      top.children.push(markdown.charAt(start))
      at = start + 1
    }
  }
  return root.children
}

/** The elements of a tree in the order written; what a closed element named `passOver` holds is passed over. */
function elementsOf(nodes: readonly Node[], passOver: string | null, found: Element[] = []): Element[] {
  for (const node of nodes) {
    if (typeof node === "string") continue
    found.push(node)
    if (!node.closed || node.name !== passOver) elementsOf(node.children, passOver, found)
  }
  return found
}

/** The ids the elements of one name give, each once in the order written; null where one of them gives none. */
function idsOf(
  elements: readonly Element[],
  name: string,
  idOf: (attributes: ReadonlyMap<string, string>) => string | null
): string[] | null {
  const ids = elements.filter((element) => element.name === name).map((element) => idOf(element.attributes))
  return ids.every((id) => id !== null) ? [...new Set(ids)] : null
}

/** The page a link leads to: Notion's links end in its id, after its title (`/p/Release-process-<id>`), and a bare id is one too. */
function linkedPage(link: string): string | null {
  const [address = ""] = link.split(/[?#]/, 1)
  // No `/` is a digit, so 32 digits that end the address, its dashes gone, lie in its last segment.
  return notionId(address.replaceAll("-", "").slice(-32))
}

/** The data source a database's tag names by its address. */
function dataSourceOf(address: string): string | null {
  return address.startsWith(DATA_SOURCE) ? notionId(address.slice(DATA_SOURCE.length)) : null
}

/** The match of a pattern that begins exactly at `index`; null where none does. */
function matchAt(pattern: RegExp, text: string, index: number): RegExpExecArray | null {
  const sticky = new RegExp(pattern, "y")
  sticky.lastIndex = index
  return sticky.exec(text)
}

/** Whether the line that holds an index is a row of a table written with pipes, asked of indexes that only grow. */
function pipeRows(markdown: string): (index: number) => boolean {
  let lineStart = 0
  let lineEnd = markdown.indexOf("\n")
  return (index) => {
    while (lineEnd !== -1 && lineEnd < index) {
      lineStart = lineEnd + 1
      lineEnd = markdown.indexOf("\n", lineStart)
    }
    return matchAt(PIPE_ROW, markdown, lineStart) !== null
  }
}

/** A tag's attributes by name, their values as written. */
function attributesOf(written: string): ReadonlyMap<string, string> {
  return new Map([...written.matchAll(ATTRIBUTE)].map(([, name = "", value = ""]) => [name, value]))
}

/** Where a code block fenced at `start` ends: after a fence of its own character at least as long, else with the text. */
function fenceEnd(markdown: string, start: number): number | null {
  const opening = matchAt(FENCE, markdown, start)
  const fence = opening?.[1] ?? opening?.[2]
  if (opening === null || fence === undefined) return null
  const closing = new RegExp(`^[ \\t]*[${fence.charAt(0)}]{${fence.length},}[ \\t]*$`, "gm")
  closing.lastIndex = start + opening[0].length
  const found = closing.exec(markdown)
  return found === null ? markdown.length : found.index + found[0].length
}

function textOf(nodes: readonly Node[], nameOf: NameOf): string {
  return nodes.map((node) => (typeof node === "string" ? node : elementText(node, nameOf))).join("")
}

function elementText(element: Element, nameOf: NameOf): string {
  const { name, attributes, children, closed } = element
  if (!closed) return textOf(children, nameOf)
  if (name === "code") {
    const code = textOf(children, nameOf)
    return code === "" ? "" : `\`${code}\``
  }
  if (name === "mention") return mentionText(element, nameOf)
  if (name === "br") return "\n"
  if (name === "date") return dateText(attributes)
  if (name === "ul" || name === "ol") return block(listText(element, nameOf))
  if (name === "table") return block(tableText(element, nameOf))
  // The transcript is left out of a page's Markdown unless asked for, and its tag holds a placeholder in its place.
  if (name === "meeting-notes-section-transcript") return ""
  const inner = edges(textOf(children, nameOf))
  const heading = name === "toggle" ? attributes.get("heading") : name
  const level = name === "meeting-notes" ? 2 : HEADINGS.get(heading ?? "")
  if (level !== undefined) {
    const [title, rest] = titled(inner)
    return block(joined([headingText(level, title), rest]))
  }
  if (CONTAINERS.has(name)) return block(inner)
  if (name === "li") return block(itemText("- ", 2, inner))
  if (name === "todo") return block(itemText(attributes.get("checked") === "true" ? "- [x] " : "- [ ] ", 2, inner))
  if (name === "link-preview") return joined([attributes.get("url"), flat(inner)], " ")
  if (name === "bookmark" || name === "embed") return block(joined([attributes.get("source"), flat(inner)], " "))
  if (name === "equation" || name === "external_object_instance") return block(flat(inner))
  const kind = KINDS.get(name)
  if (kind !== undefined) return block(`${kind}: ${flat(inner)}`)
  const media = MEDIA.get(name)
  if (media !== undefined) return block(`[${joined([media, flat(inner)], ": ")}]`)
  const section = SECTIONS.get(name)
  if (section !== undefined) return block(joined([`### ${section}`, inner]))
  // `<b>`, `<i>`, `<s>`, `<u>`, `<span>`, and any tag Notion has not named: what lies between stays.
  return inner
}

/** A person by their name, or as someone; anything else by its label alone, which is copied as written. */
function mentionText({ attributes, children }: Element, nameOf: NameOf): string {
  const label = flat(textOf(children, nameOf))
  const url = attributes.get("url") ?? ""
  if (label !== "" || !url.startsWith(PERSON)) return label
  const id = notionId(url.slice(PERSON.length))
  const name = flat((id === null ? null : nameOf(id)) ?? "")
  return `@${name === "" ? "someone" : name}`
}

/** A date's day and time, then `to` and its end where it has one. */
function dateText(attributes: ReadonlyMap<string, string>): string {
  const start = joined([attributes.get("start"), attributes.get("start-time")], " ")
  return joined([start, joined([attributes.get("end"), attributes.get("end-time")], " ")], " to ")
}

function listText(list: Element, nameOf: NameOf): string {
  let number = 0
  const items = list.children.map((child) => {
    if (typeof child === "string" || !child.closed || child.name !== "li") return trimLines(textOf([child], nameOf))
    number += 1
    const marker = list.name === "ol" ? `${number}. ` : "- "
    return itemText(marker, marker.length, edges(textOf(child.children, nameOf)))
  })
  return joined(items, "\n")
}

/** A table as a pipe table: a line for each row, whose cells hold no line break and no bare `|`. */
function tableText(table: Element, nameOf: NameOf): string {
  const rows = childrenNamed(table, ["tr"]).map((row) =>
    childrenNamed(row, ["th", "td"]).map((cell) => flat(textOf(cell.children, nameOf)).replaceAll("|", "\\|"))
  )
  const dashes = table.attributes.get("header-row") === "true" ? rows.slice(0, 1).map((cells) => cells.map(() => "---")) : []
  return [...rows.slice(0, 1), ...dashes, ...rows.slice(1)].map((cells) => `| ${cells.join(" | ")} |`).join("\n")
}

/** What an element holds of the elements so named, each closed. */
function childrenNamed(element: Element, names: readonly string[]): Element[] {
  return element.children.filter((child): child is Element => typeof child !== "string" && child.closed && names.includes(child.name))
}

/** An item of a list: its marker, its title, and its children under it, indented as far as the title. */
function itemText(marker: string, indent: number, content: string): string {
  const [title, children] = titled(content)
  const [first = "", ...others] = (children === "" ? title : `${title}\n${children}`).split("\n")
  return [`${marker}${first}`, ...others.map((line) => (line === "" ? line : `${" ".repeat(indent)}${line}`))].join("\n")
}

/** A heading on one line; nothing for one with no title, which the chunker would not take for a heading. */
function headingText(level: number, title: string): string {
  const text = flat(title)
  return text === "" ? "" : `${"#".repeat(level)} ${text}`
}

/** A container's title, its first lines, and its children, which follow a blank line. */
function titled(content: string): [string, string] {
  const blank = /\n[ \t]*\n/.exec(content)
  return blank === null ? [content, ""] : [content.slice(0, blank.index), trimLines(content.slice(blank.index + blank[0].length))]
}

/** What a pair of tags holds, without the line breaks that go with its tags: Notion writes a block's text on lines of its own. */
function edges(text: string): string {
  const head = text.startsWith("\n") ? text.slice(1) : text
  return head.endsWith("\n") ? head.slice(0, -1) : head
}

/** A block on lines of its own, apart from what is around it however Notion wrote it. */
function block(text: string): string {
  return text === "" ? "" : `\n\n${text}\n\n`
}

/** A title, a caption or a label on one line. */
function flat(text: string): string {
  const lines = text.split("\n").map((line) => line.trim())
  return joined(lines, " ")
}

/** The text without the blank lines that begin it and the spaces and lines that end it. */
function trimLines(text: string): string {
  return text.replace(/^(?:[ \t]*\n)+/, "").trimEnd()
}

/** The parts that hold any text, joined. */
function joined(parts: readonly (string | undefined)[], separator = "\n\n"): string {
  return parts.filter((part) => part !== undefined && part !== "").join(separator)
}
