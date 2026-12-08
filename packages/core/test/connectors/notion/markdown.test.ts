import { describe, expect, test } from "vitest"
import { plainText } from "../../../src/connectors/notion/markdown"
import { chunkUnit } from "../../../src/ingest/chunker"
import type { Unit } from "../../../src/ingest/units"
import { dashed, HANDBOOK, MAYA, PRIYA, RELEASE, ROADMAP, ROADMAP_ROWS, UNNAMED } from "./support"

// Each rule is held twice: once as one line, and once as Notion writes a block, its tags and its text each on a line of its
// own and its children after a blank line. The addresses are made up; a file's carries a signature, as Notion's do.

const NAMES = new Map([
  [MAYA, "Maya Okafor"],
  [PRIYA, "Priya Raman"]
])
const RELEASE_LINK = `https://app.notion.com/p/Release-process-${RELEASE}`
const ROADMAP_LINK = `https://app.notion.com/p/Roadmap-${ROADMAP}`
const SIGNED =
  "https://files.example.test/secure/chart.png?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Expires=3600&X-Amz-Signature=5d41402abc4b2a76"

/** The text kept of a page's Markdown, where Maya and Priya have names and nobody else has one. */
function text(markdown: string): string {
  return plainText(markdown, (id) => NAMES.get(id) ?? null)
}

/** A block as Notion writes it: each tag, and each line of text between them, on a line of its own. */
function lines(...written: string[]): string {
  return written.join("\n")
}

// Every tag Notion's guide to its Markdown names, with `<code>` and `<unknown>`, which its other pages name.
const GUIDE_TAGS = [
  ...["b", "i", "s", "u", "span", "code", "mention", "date", "link-preview", "br"],
  ...["p", "h1", "h2", "h3", "h4", "quote", "toggle", "callout", "ul", "ol", "li", "todo", "columns", "column", "tabs", "tab", "mail"],
  ...["meeting-notes", "meeting-notes-section-summary", "meeting-notes-section-notes", "meeting-notes-section-transcript"],
  ...["equation", "table-of-contents", "image", "pdf", "file", "audio", "video", "bookmark", "embed", "external_object_instance"],
  ...["page", "folder", "database", "synced-block", "synced-block-reference", "custom-block"],
  ...["table", "colgroup", "col", "tr", "th", "td", "unknown"]
]

/** A page that holds each of them, written as Notion writes it. */
const EVERY_TAG = lines(
  '<h1 color="blue">',
  "Release handbook",
  "</h1>",
  "",
  `Read <b>this</b>, <i>that</i>, <s>not this</s>, <u>and this</u> <span color="orange" discussion-urls="discussion://one">first</span>: <code>Map<K, V></code>, <mention url="user://${dashed(MAYA)}" />, <mention url="${RELEASE_LINK}">Array<string> helpers</mention>, <date start="2026-11-02" start-time="09:30" time-zone="Europe/Berlin" /> and <link-preview url="https://example.test/pull/7" source="github" />.`,
  "",
  '<p color="gray_bg">',
  "One line<br />and the next",
  "</p>",
  "",
  "<h2>",
  "Two",
  "</h2>",
  "",
  '<h3 color="red">',
  "Three",
  "</h3>",
  "",
  "<h4>",
  "Four",
  "</h4>",
  "",
  '<quote color="purple_bg">',
  "Quoted",
  "",
  '<callout icon="💡" color="yellow_bg">',
  "Called out",
  "</callout>",
  "</quote>",
  "",
  '<toggle heading="h2">',
  "Toggled heading",
  "",
  "Toggled child",
  "</toggle>",
  "",
  "<ul>",
  '<li color="blue">',
  "Bullet",
  "</li>",
  "</ul>",
  "",
  '<ol type="1">',
  "<li>",
  "Numbered",
  "</li>",
  "</ol>",
  "",
  '<todo checked="true" color="green">',
  "Done",
  "</todo>",
  "",
  "<columns>",
  '<column ratio="50">',
  "Left",
  "</column>",
  '<column ratio="50">',
  "Right",
  "</column>",
  "</columns>",
  "",
  "<tabs>",
  '<tab icon="📄">',
  "Tabbed",
  "</tab>",
  "</tabs>",
  "",
  '<mail to="maya.okafor@example.test" from="priya.raman@example.test" subject="Launch">',
  "Mailed",
  "</mail>",
  "",
  `<meeting-notes attendees="user://${dashed(MAYA)},user://${dashed(PRIYA)}" view-url="https://app.notion.com/p/Weekly-sync" legacy="true">`,
  "Weekly sync",
  "",
  "<meeting-notes-section-summary>",
  "Summed up",
  "</meeting-notes-section-summary>",
  "",
  "<meeting-notes-section-notes>",
  "Noted",
  "</meeting-notes-section-notes>",
  "",
  "<meeting-notes-section-transcript>",
  "Transcript omitted. Ask with include_transcript=true to load it.",
  "</meeting-notes-section-transcript>",
  "</meeting-notes>",
  "",
  '<equation color="blue">',
  "x + y = z",
  "</equation>",
  "",
  '<table-of-contents color="gray" />',
  "",
  `![Chart](${SIGNED})`,
  "",
  `<image source="${SIGNED}" color="gray">`,
  "Pictured",
  "</image>",
  "",
  `<pdf source="${SIGNED}">`,
  "Printed",
  "</pdf>",
  "",
  `<file source="${SIGNED}" url="https://app.notion.com/p/Budget">`,
  "Filed",
  "</file>",
  "",
  `<audio source="${SIGNED}" />`,
  "",
  `<video source="${SIGNED}" />`,
  "",
  '<bookmark source="https://example.test/guide" />',
  "",
  '<embed source="https://example.test/board">',
  "Embedded",
  "</embed>",
  "",
  '<external_object_instance integration="github">',
  "Linked board",
  "</external_object_instance>",
  "",
  `<page url="${RELEASE_LINK}" color="blue">`,
  "Release process",
  "</page>",
  "",
  '<folder url="https://app.notion.com/p/Designs">',
  "Designs",
  "</folder>",
  "",
  `<database url="${ROADMAP_LINK}" data-source-url="collection://${dashed(ROADMAP_ROWS)}" inline="true" icon="🗺️" wiki="false">`,
  "Roadmap",
  "</database>",
  "",
  '<synced-block url="https://app.notion.com/p/Synced#original">',
  "Synced here",
  "</synced-block>",
  "",
  '<synced-block-reference url="https://app.notion.com/p/Synced#original" notice="Shown from elsewhere">',
  "Synced there",
  "</synced-block-reference>",
  "",
  '<custom-block definition-id="2b4c6d8e-0a1b-4c3d-9e5f-7a8b9c0d1e2f" url="https://app.notion.com/p/Custom#block" />',
  "",
  '<table fit-page-width="true" header-row="true" header-column="false">',
  "<colgroup>",
  '<col width="180" color="gray" />',
  "</colgroup>",
  '<tr color="gray">',
  "<th>",
  "Name",
  "</th>",
  "</tr>",
  "<tr>",
  '<td color="blue">',
  "Spec",
  "</td>",
  "</tr>",
  "</table>",
  "",
  "<p />",
  "",
  '<unknown url="https://app.notion.com/p/Handbook#breadcrumb" alt="breadcrumb"/>'
)

describe("the text kept of a page's Markdown", () => {
  test("keeps the words of bold, slanted, struck, underlined and coloured text, and none of the tags", () => {
    expect(text('<b>bold</b>, <i>slanted</i>, <s>struck</s>, <u>underlined</u> and <span color="orange">orange</span>')).toBe(
      "bold, slanted, struck, underlined and orange"
    )
    expect(text(lines('<p color="gray_bg">', 'Ship <b>today</b>, <span color="orange"><u>not</u></span> later', "</p>"))).toBe(
      "Ship today, not later"
    )
  })

  test("writes inline code between backticks, as written", () => {
    expect(text("<code>pnpm check</code>")).toBe("`pnpm check`")
    expect(text(lines('<p color="gray_bg">', "Run <code>pnpm check</code> before a commit", "</p>"))).toBe(
      "Run `pnpm check` before a commit"
    )
  })

  test("breaks a line where Notion writes a break, and in a table's cell puts a space there", () => {
    expect(text("One line<br />and the next")).toBe("One line\nand the next")
    expect(text(lines('<p color="gray_bg">', "One line<br />and the next", "</p>"))).toBe("One line\nand the next")
    expect(text("<table><tr><td>One line<br />and the next</td></tr></table>")).toBe("| One line and the next |")
    expect(text(lines("<table>", "<tr>", "<td>", "One line<br />and the next", "</td>", "</tr>", "</table>"))).toBe(
      "| One line and the next |"
    )
  })

  test("puts a space where Notion writes a break in a cell of a table it writes with pipes", () => {
    const table = lines("| Name | Notes |", "| --- | --- |", "| Spec | One line<br />and the next |", "  | Plan | <b>a</b><br /><br />b |")

    expect(text(table)).toBe(lines("| Name | Notes |", "| --- | --- |", "| Spec | One line and the next |", "  | Plan | a  b |"))
    expect(text(lines("| Name |", "", "One line<br />and the next"))).toBe(lines("| Name |", "", "One line", "and the next"))
  })

  test("names a mentioned person by the name they are given, asked for by the id Kuroko keeps, or as someone", () => {
    const asked: string[] = []
    const mentions = [MAYA, UNNAMED].map((id) => `<mention url="user://${dashed(id)}" />`).join(" and ")
    const kept = plainText(`${mentions} and <mention url="user://me" />`, (id) => {
      asked.push(id)
      return NAMES.get(id) ?? null
    })

    expect(kept).toBe("@Maya Okafor and @someone and @someone")
    expect(asked).toEqual([MAYA, UNNAMED])
    expect(text(lines("<p>", `Ask <mention url="user://${dashed(PRIYA)}" /> first`, "</p>"))).toBe("Ask @Priya Raman first")
  })

  test("keeps a mention's label as written, and nothing of a mention with no label but a person's", () => {
    const labelled = [
      `<mention url="${RELEASE_LINK}">Release process</mention>`,
      `<mention url="${ROADMAP_LINK}" type="database">Roadmap</mention>`,
      `<mention url="collection://${dashed(ROADMAP_ROWS)}">Roadmap rows</mention>`,
      '<mention url="agent://4c3d2b1a-0f9e-4d8c-8b7a-6f5e4d3c2b1a">Helper</mention>'
    ]
    const unlabelled = [`<mention url="${RELEASE_LINK}" />`, `<mention url="collection://${dashed(ROADMAP_ROWS)}" />`]

    expect(labelled.map(text)).toEqual(["Release process", "Roadmap", "Roadmap rows", "Helper"])
    expect(text(`<mention url="user://${dashed(MAYA)}">Maya at the desk</mention>`)).toBe("Maya at the desk")
    expect(unlabelled.map(text)).toEqual(["", ""])
    expect(text(lines("<p>", `See <mention url="${RELEASE_LINK}">Release process</mention> first`, "</p>"))).toBe(
      "See Release process first"
    )
    expect(text(lines(`<mention url="${RELEASE_LINK}">`, "Release", "process", "</mention>"))).toBe("Release process")
  })

  test("writes a date as its day and its time, and its end after `to` where it has one, never its zone", () => {
    expect(text('<date start="2026-11-02" start-time="09:30" time-zone="America/Los_Angeles" />')).toBe("2026-11-02 09:30")
    expect(text('<date start="2026-11-02" start-time="09:30" end="2026-11-02" end-time="10:30" time-zone="Europe/Berlin" />')).toBe(
      "2026-11-02 09:30 to 2026-11-02 10:30"
    )
    expect(text('<date start="2026-12-16" end="2026-12-18" />')).toBe("2026-12-16 to 2026-12-18")
    expect(text(lines("<p>", 'Stand-up <date start="2026-11-02" start-time="09:30" time-zone="America/Los_Angeles" />', "</p>"))).toBe(
      "Stand-up 2026-11-02 09:30"
    )
  })

  test("writes the four headings as Markdown headings, each on one line", () => {
    expect(["<h1>One</h1>", "<h2>Two</h2>", "<h3>Three</h3>", "<h4>Four</h4>"].map(text)).toEqual([
      "# One",
      "## Two",
      "### Three",
      "#### Four"
    ])
    expect(text(lines('<h1 color="blue">', "Heading", "</h1>"))).toBe("# Heading")
    expect(text(lines('<h4 color="red">', "Heading", "</h4>"))).toBe("#### Heading")
    expect(text(lines("Before", "", "<h2>", "</h2>", "", "After"))).toBe("Before\n\nAfter")
  })

  test("writes a toggled heading as a heading, its children after it", () => {
    expect(text('<toggle heading="h2">Title</toggle>')).toBe("## Title")
    expect(text(lines('<toggle heading="h3" color="blue">', "Title", "", "Children", "</toggle>"))).toBe("### Title\n\nChildren")
  })

  test("drops the tags of a paragraph, a quote, a callout, a toggle, columns, tabs, a synced block and a mail, keeping what they hold", () => {
    const oneLine = [
      '<p color="gray_bg">Text</p>',
      '<quote color="purple_bg">Text</quote>',
      '<callout icon="💡" color="yellow_bg">Text</callout>',
      "<toggle>Text</toggle>",
      '<columns><column ratio="50">Text</column></columns>',
      '<tabs><tab icon="📄">Text</tab></tabs>',
      '<synced-block url="https://app.notion.com/p/Synced#original">Text</synced-block>',
      '<synced-block-reference url="https://app.notion.com/p/Synced#original">Text</synced-block-reference>',
      '<mail to="maya.okafor@example.test" subject="Launch">Text</mail>'
    ]
    const notions = [
      lines('<p color="gray_bg">', "Text", "", "Children", "</p>"),
      lines('<quote color="purple_bg">', "Text", "", "Children", "</quote>"),
      lines('<callout icon="💡" color="yellow_bg">', "Text", "", "Children", "</callout>"),
      lines("<toggle>", "Text", "", "Children", "</toggle>"),
      lines('<synced-block url="https://app.notion.com/p/Synced#original">', "Text", "", "Children", "</synced-block>"),
      lines('<synced-block-reference url="https://app.notion.com/p/Synced#original">', "Text", "", "Children", "</synced-block-reference>"),
      lines('<mail to="maya.okafor@example.test" subject="Launch">', "Text", "", "Children", "</mail>")
    ]

    expect(oneLine.map(text)).toEqual(oneLine.map(() => "Text"))
    expect(notions.map(text)).toEqual(notions.map(() => "Text\n\nChildren"))
    expect(text(lines('<p color="gray_bg">', "Text", "</p>"))).toBe("Text")
    expect(text("<columns><column>Left</column><column>Right</column></columns>")).toBe("Left\n\nRight")
    expect(text(lines("<columns>", "<column>", "Left", "</column>", "<column>", "Right", "</column>", "</columns>"))).toBe("Left\n\nRight")
    expect(text(lines("<tabs>", '<tab icon="📄">', "First", "", "Its text", "</tab>", "<tab>", "Second", "</tab>", "</tabs>"))).toBe(
      "First\n\nIts text\n\nSecond"
    )
  })

  test("writes the items of a list with a dash, and of a numbered list with their numbers", () => {
    expect(text("<ul><li>First</li><li>Second</li></ul>")).toBe("- First\n- Second")
    expect(text("<ol><li>First</li><li>Second</li></ol>")).toBe("1. First\n2. Second")
    expect(text("<ul><li>First</li></ul><ol><li>Second</li></ol>")).toBe("- First\n\n1. Second")
    expect(text("<ul><li>First</li>loose words</ul>")).toBe("- First\nloose words")
    expect(text(lines("<li>", "Item of no list", "</li>"))).toBe("- Item of no list")
    expect(text(lines("<ul>", '<li color="blue">', "Item", "</li>", "</ul>"))).toBe("- Item")
    expect(text(lines('<ol type="1">', "<li>", "First", "</li>", '<li color="blue">', "Second", "</li>", "</ol>"))).toBe(
      "1. First\n2. Second"
    )
  })

  test("writes a to-do with its box ticked or not", () => {
    expect(text('<todo checked="true">Done</todo>')).toBe("- [x] Done")
    expect(text('<todo checked="false">Open</todo>')).toBe("- [ ] Open")
    expect(text(lines('<todo checked="false" color="green">', "Task", "</todo>"))).toBe("- [ ] Task")
  })

  test("writes a table as a line of cells for each row, under a line of dashes where its first row is a header", () => {
    const oneLine =
      '<table header-row="true"><colgroup><col width="180" /><col /></colgroup><tr><th>Name</th><th>Owner</th></tr><tr><td>Spec</td><td>Maya</td></tr></table>'
    const notion = lines(
      '<table fit-page-width="true" header-row="true" header-column="false">',
      "<colgroup>",
      '<col width="180" />',
      '<col color="gray" />',
      "</colgroup>",
      '<tr color="gray">',
      "<td>",
      "Name",
      "</td>",
      "<td>",
      "Owner",
      "</td>",
      "</tr>",
      "<tr>",
      '<td color="blue">',
      "Release",
      "notes",
      "</td>",
      "<td>",
      "Maya",
      "</td>",
      "</tr>",
      "</table>"
    )

    expect(text(oneLine)).toBe("| Name | Owner |\n| --- | --- |\n| Spec | Maya |")
    expect(text(notion)).toBe("| Name | Owner |\n| --- | --- |\n| Release notes | Maya |")
    expect(text("<table><tr><td>Spec</td><td>Maya</td></tr></table>")).toBe("| Spec | Maya |")
    expect(text("<table><tr><td>Spec | draft</td><td>Maya</td></tr></table>")).toBe("| Spec \\| draft | Maya |")
  })

  test("names a subpage, a database and a folder by their titles", () => {
    expect(text(`<page url="${RELEASE_LINK}">Release process</page>`)).toBe("Subpage: Release process")
    expect(
      text(`<database url="${ROADMAP_LINK}" data-source-url="collection://${dashed(ROADMAP_ROWS)}" inline="true">Roadmap</database>`)
    ).toBe("Database: Roadmap")
    expect(text('<folder url="https://app.notion.com/p/Designs">Designs</folder>')).toBe("Folder: Designs")
    expect(text(lines(`<page url="${RELEASE_LINK}" color="blue">`, "Release process", "</page>"))).toBe("Subpage: Release process")
    expect(
      text(
        lines(
          `<database url="${ROADMAP_LINK}" data-source-url="collection://${dashed(ROADMAP_ROWS)}" inline="true">`,
          "Roadmap",
          "</database>"
        )
      )
    ).toBe("Database: Roadmap")
    expect(text(lines('<folder url="https://app.notion.com/p/Designs">', "Designs", "</folder>"))).toBe("Folder: Designs")
  })

  test("writes an image as its caption, or as an image alone, and never its address", () => {
    expect(text(`![Launch chart](${SIGNED})`)).toBe("[image: Launch chart]")
    expect(text(`![](${SIGNED})`)).toBe("[image]")
    expect(text(`<image source="${SIGNED}">Launch chart</image>`)).toBe("[image: Launch chart]")
    expect(text(`<image source="${SIGNED}" />`)).toBe("[image]")
    expect(text(lines(`<image source="${SIGNED}" color="gray">`, "Launch chart", "</image>"))).toBe("[image: Launch chart]")
  })

  test("writes a file, a PDF, a sound and a video as a file, with its caption where it has one", () => {
    const oneLine = [
      `<file source="${SIGNED}">Budget</file>`,
      `<pdf source="${SIGNED}" />`,
      `<audio source="${SIGNED}">Stand-up</audio>`,
      `<video source="${SIGNED}" />`
    ]

    expect(oneLine.map(text)).toEqual(["[file: Budget]", "[file]", "[file: Stand-up]", "[file]"])
    expect(text(lines(`<pdf source="${SIGNED}">`, "Budget", "</pdf>"))).toBe("[file: Budget]")
    expect(text(lines(`<video source="${SIGNED}">`, "Demo", "</video>"))).toBe("[file: Demo]")
  })

  test("writes a bookmark, an embed and a link's preview as their address, then the caption where there is one", () => {
    const oneLine = [
      '<bookmark source="https://example.test/guide" />',
      '<embed source="https://example.test/board" />',
      '<link-preview url="https://example.test/pull/7" source="github" />',
      '<bookmark source="https://example.test/guide">Style guide</bookmark>',
      '<embed source="https://example.test/board">Launch board</embed>'
    ]

    expect(oneLine.map(text)).toEqual([
      "https://example.test/guide",
      "https://example.test/board",
      "https://example.test/pull/7",
      "https://example.test/guide Style guide",
      "https://example.test/board Launch board"
    ])
    expect(text(lines('<bookmark source="https://example.test/guide">', "Style guide", "</bookmark>"))).toBe(
      "https://example.test/guide Style guide"
    )
    expect(text(lines('<embed source="https://example.test/board">', "Launch board", "</embed>"))).toBe(
      "https://example.test/board Launch board"
    )
  })

  test("writes meeting notes as a heading, with a heading for the summary and one for the notes", () => {
    const oneLine = `<meeting-notes attendees="user://${dashed(MAYA)}" view-url="https://app.notion.com/p/Weekly-sync" legacy="true">Weekly sync<meeting-notes-section-notes>Noted</meeting-notes-section-notes><meeting-notes-section-summary>Summed up</meeting-notes-section-summary></meeting-notes>`
    const notion = lines(
      '<meeting-notes view-url="https://app.notion.com/p/Weekly-sync">',
      "Weekly sync",
      "",
      "<meeting-notes-section-summary>",
      "Summed up",
      "</meeting-notes-section-summary>",
      "",
      "<meeting-notes-section-notes>",
      "Noted",
      "</meeting-notes-section-notes>",
      "</meeting-notes>"
    )

    expect(text(oneLine)).toBe("## Weekly sync\n\n### Notes\n\nNoted\n\n### Summary\n\nSummed up")
    expect(text(notion)).toBe("## Weekly sync\n\n### Summary\n\nSummed up\n\n### Notes\n\nNoted")
  })

  test("keeps nothing of a meeting's transcript, nor of the words Notion puts in its place", () => {
    const placeholder = "Transcript omitted. Ask with include_transcript=true to load it."
    const notion = lines(
      "<meeting-notes>",
      "Weekly sync",
      "",
      "<meeting-notes-section-transcript>",
      placeholder,
      "</meeting-notes-section-transcript>",
      "</meeting-notes>"
    )

    expect(
      text(`<meeting-notes>Weekly sync<meeting-notes-section-transcript>${placeholder}</meeting-notes-section-transcript></meeting-notes>`)
    ).toBe("## Weekly sync")
    expect(text(notion)).toBe("## Weekly sync")
  })

  test("keeps an equation's text and the name of another service's object", () => {
    expect(text('<equation color="blue">x + y = z</equation>')).toBe("x + y = z")
    expect(text('<external_object_instance integration="github">Launch board</external_object_instance>')).toBe("Launch board")
    expect(text(lines('<equation color="blue">', "x + y", "= z", "</equation>"))).toBe("x + y = z")
    expect(text(lines('<external_object_instance integration="figma">', "Launch board", "</external_object_instance>"))).toBe(
      "Launch board"
    )
  })

  test("keeps nothing of a block Notion could not write, a custom block, a table of contents or an empty paragraph", () => {
    const nothing = [
      '<unknown url="https://app.notion.com/p/Handbook#breadcrumb" alt="breadcrumb"/>',
      '<custom-block definition-id="2b4c6d8e-0a1b-4c3d-9e5f-7a8b9c0d1e2f" url="https://app.notion.com/p/Custom#block" />',
      '<table-of-contents color="gray" />',
      "<p />"
    ]

    expect(nothing.map(text)).toEqual(["", "", "", ""])
    expect(text(lines("Before", "", ...nothing.flatMap((written) => [written, ""]), "After"))).toBe("Before\n\nAfter")
  })

  test("writes a heading Notion puts on three lines as one line the chunker cuts a document at", () => {
    const kept = text(lines('<h1 color="blue">', "Heading", "</h1>", "", "What the section says."))
    const unit: Unit = {
      key: `document:page:${HANDBOOK}`,
      kind: "document",
      source: "notion",
      title: "Engineering handbook",
      titleObjectId: null,
      url: null,
      visibility: "private",
      ts: "2026-10-10T09:00:00.000Z",
      parts: [{ objectId: `page:${HANDBOOK}`, eventSeq: 1, text: kept }]
    }

    expect(kept).toBe("# Heading\n\nWhat the section says.")
    expect(chunkUnit(unit).map((chunk) => chunk.title)).toEqual(["Engineering handbook › Heading"])
  })

  test("joins the lines of a title into one", () => {
    expect(text(lines(`<page url="${RELEASE_LINK}">`, "Release", "process", "</page>"))).toBe("Subpage: Release process")
    expect(text(lines("<h2>", "Release", "process", "</h2>"))).toBe("## Release process")
  })

  test("writes the children of a list's item under it", () => {
    const notion = lines(
      "<ul>",
      '<li color="blue">',
      "Prepare the release",
      "",
      "- Write the notes",
      "- Tag it",
      "</li>",
      "<li>",
      "Ship it",
      "</li>",
      "</ul>"
    )
    const nested = lines("<ol>", "<li>", "Prepare", "", "<ul>", "<li>", "Write the notes", "</li>", "</ul>", "</li>", "</ol>")

    expect(text(notion)).toBe("- Prepare the release\n  - Write the notes\n  - Tag it\n- Ship it")
    expect(text(nested)).toBe("1. Prepare\n   - Write the notes")
  })

  test("drops a tag it does not know, keeping the text between a pair", () => {
    expect(text("<sidebar>kept words</sidebar>")).toBe("kept words")
    expect(text(lines('<sidebar color="blue">', "kept words", "</sidebar>"))).toBe("kept words")
    expect(text('Before <sidebar url="https://example.test/x" /> after')).toBe("Before  after")
    expect(text('<sidebar url="https://example.test/x" />')).toBe("")
  })

  test("reads a tag that is never closed, or closed with none open, as no tag", () => {
    expect(text("<b>bold, and on")).toBe("bold, and on")
    expect(text("<h1>Heading, and on")).toBe("Heading, and on")
    expect(text("on</b> and on")).toBe("on and on")
    expect(text(lines("<p>", "<b>bold", "</p>", "", "after"))).toBe("bold\n\nafter")
    expect(text(lines(`<page url="${RELEASE_LINK}">Release <b>process</page>`, "", "after"))).toBe("Subpage: Release process\n\nafter")
  })

  test("reads a tag opened inside 256 others as no tag, keeping its text, however deep the page goes", () => {
    const within = (depth: number): string => `${"<toggle>".repeat(depth)}<h1>Title</h1>${"</toggle>".repeat(depth)}`
    const deep = `${"<toggle>\nTitle\n\n".repeat(5_000)}${"<b>x".repeat(5_000)}${"\n</toggle>".repeat(5_000)}`

    expect(text(within(255))).toBe("# Title")
    expect(text(within(256))).toBe("Title")
    expect(text(deep)).toBe(`${"Title\n\n".repeat(5_000)}${"x".repeat(5_000)}`)
  })

  test("copies a fenced code block as written, tags, escapes and all", () => {
    const fenced = lines("```html", '<b>bold</b> \\<i> <page url="x">Notes</page>', "```")
    const tildes = lines("~~~", "<b>bold</b>", "~~~")
    const longer = lines("````md", "```", "<b>bold</b>", "```", "````")
    const open = lines("```", "<b>bold</b>")
    const mixed = lines("```", "~~~", "<b>bold</b>", "```")

    expect([fenced, tildes, longer, open, mixed].map(text)).toEqual([fenced, tildes, longer, open, mixed])
    expect(text(lines("<toggle>", "Example", "", "```ts", "const map = new Map<string, number>()", "```", "</toggle>"))).toBe(
      lines("Example", "", "```ts", "const map = new Map<string, number>()", "```")
    )
  })

  test("takes a line of backticks whose info string holds a backtick for text", () => {
    expect(text("``` and <b>bold</b> and ` and")).toBe("``` and bold and ` and")
  })

  test("copies the content of inline code as written, up to its closing tag", () => {
    expect(text("<code>Map<K, V></code>")).toBe("`Map<K, V>`")
    expect(text("Run <code></code> it")).toBe("Run  it")
    expect(text("<code>a \\< b &amp; <b>c</b></code>")).toBe("`a \\< b &amp; <b>c</b>`")
  })

  test("copies a mention's label as written", () => {
    expect(text(`<mention url="${RELEASE_LINK}">Array<string> helpers</mention>`)).toBe("Array<string> helpers")
    expect(text(`<mention url="${RELEASE_LINK}">a \\< b</mention>`)).toBe("a \\< b")
  })

  test("leaves a `<` that begins no tag as it is", () => {
    expect(text("a < b, <3 and <https://example.test>")).toBe("a < b, <3 and <https://example.test>")
    expect(text("<3>, <_draft> and <v.2>")).toBe("<3>, <_draft> and <v.2>")
  })

  test("reads an escaped `<` as text, so that what follows it is never read as a tag", () => {
    expect(text('\\<page url="x">')).toBe('<page url="x">')
    expect(text(lines("Write", "", '\\<page url="x">Notes\\</page>', "", "to link a page"))).toBe(
      'Write\n\n<page url="x">Notes</page>\n\nto link a page'
    )
  })

  test("decodes no entity", () => {
    expect(text("&lt;b&gt; and &amp;")).toBe("&lt;b&gt; and &amp;")
    expect(text("<b>&amp;</b>")).toBe("&amp;")
  })

  test("keeps no part of an image's or a file's signed address", () => {
    const signed = [`![Launch chart](${SIGNED})`, `<image source="${SIGNED}">Launch chart</image>`, `<file source="${SIGNED}" />`]
    const kept = signed.map(text).join("\n")

    expect(kept).toBe("[image: Launch chart]\n[image: Launch chart]\n[file]")
    for (const part of ["files.example.test", "secure", "chart.png", "X-Amz", "5d41402abc4b2a76", "3600"]) expect(kept).not.toContain(part)
  })

  test("reads an image whose caption holds a pair of brackets, or whose address holds a pair of parentheses", () => {
    expect(text(`![Figure [1]: the launch](${SIGNED})`)).toBe("[image: Figure [1]: the launch]")
    expect(text("![Launch chart](https://example.test/charts/launch_(final).png)")).toBe("[image: Launch chart]")
  })

  test("leaves as written what only begins like an image", () => {
    const lookalikes = ["![".repeat(50_000), "![a](b".repeat(20_000), "![caption] and [link](https://example.test)", "![a](two words)"]

    expect(lookalikes.map(text)).toEqual(lookalikes)
  })

  test("reads an attribute that holds `>` whole, never as the end of its tag", () => {
    expect(text(lines('<mail to="maya.okafor@example.test" subject="Costs > budget">', "Mailed", "</mail>"))).toBe("Mailed")
    expect(text('<page url="https://app.notion.com/p/x?a=1>2">Release process</page>')).toBe("Subpage: Release process")
  })

  test("drops the spaces that end a line, keeps one blank line where there were more, and trims the whole", () => {
    expect(text("  \n\nFirst line   \nSecond line\t\n\n\n\nThird line\n\n  ")).toBe("First line\nSecond line\n\nThird line")
    expect(text("First line\n\n\nSecond line")).toBe("First line\n\nSecond line")
  })

  test("gives the same text for the same Markdown, every time", () => {
    expect(text(EVERY_TAG)).toBe(text(EVERY_TAG))
  })

  test("leaves no tag of those Notion names outside code and a mention's label", () => {
    const kept = text(EVERY_TAG)

    expect(GUIDE_TAGS.filter((name) => !EVERY_TAG.includes(`<${name} `) && !EVERY_TAG.includes(`<${name}>`))).toEqual([])
    expect(kept.replace("`Map<K, V>`", "").replace("Array<string> helpers", "")).not.toMatch(/<[A-Za-z]/)
    expect(kept).not.toContain("files.example.test")
    expect(kept).toContain("Release handbook")
    expect(kept).toContain("@Maya Okafor")
  })
})
