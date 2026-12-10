import { describe, expect, test } from "vitest"
import { MOST_DESCRIPTION_CHARACTERS, plainText } from "../../../src/connectors/google/text"

// Made up: the invitations to Tallybrook's ledger review and every address in them. Google's reference says only that a
// description "can contain HTML": the markup is of the kinds an editor writes, and the plain text as Outlook writes one.

const PLAN = "https://docs.tallybrook.test/ledger-plan"
const SEARCH = "https://tracker.tallybrook.test/search?q=ledger&team=core"
/** The search's address as markup writes it. */
const MARKED_SEARCH = "https://tracker.tallybrook.test/search?q=ledger&amp;team=core"

describe("an invitation's text without its markup", () => {
  test("reads an invitation as an editor marks it up: its lines, its list and where its link points", () => {
    const invitation = [
      "<html-blob>Hi all,<br><br>",
      "Agenda for the <b>ledger review</b>:<br>",
      "<ul><li>What moved since <i>Monday</i></li><li>The rollback plan</li></ul>",
      `The plan: <a href="${PLAN}">Ledger write plan</a><br>`,
      "Q&amp;A after, 15&nbsp;minutes at most.</html-blob>"
    ].join("")

    expect(plainText(invitation)).toBe(
      [
        "Hi all,",
        "",
        "Agenda for the ledger review:",
        "What moved since Monday",
        "The rollback plan",
        `The plan: Ledger write plan (${PLAN})`,
        "Q&A after, 15 minutes at most."
      ].join("\n")
    )
  })

  test("loses every tag, of any case or form, and keeps the words between them", () => {
    expect(
      plainText('<span style="color: #c00">Ledg</span>er <B>review</B>, <u>room 4</u><img src="https://docs.tallybrook.test/map.png"/>')
    ).toBe("Ledger review, room 4")
    // A document's declarations, a tag of an office suite's own namespace, and a tag written over two lines.
    expect(plainText('<!DOCTYPE html><?xml version="1.0"?><span class="MsoNormal"\n  lang="EN-US">Ledger<o:p></o:p></span>')).toBe("Ledger")
  })

  test("ends a line at <br>, </p>, </div> and </li>, and at no tag that opens, so a list's items have no line between them", () => {
    expect(plainText('One<br>Two<br/>Three<BR class="x" />Four</p>Five</div>Six</LI>Seven')).toBe("One\nTwo\nThree\nFour\nFive\nSix\nSeven")
    expect(plainText("<p>One</p><p>Two</p><ul><li>Three</li><li>Four</li></ul>Five")).toBe("One\nTwo\nThree\nFour\nFive")
  })

  test("loses what a comment, a script and a style hold, and after one never closed the rest of the text", () => {
    expect(
      plainText(
        '<style>p { color: red }</style>Agenda<!-- a note to self --> <SCRIPT type="text/javascript">alert("ledger")</SCRIPT>follows'
      )
    ).toBe("Agenda follows")
    // Whichever opens first holds the other, as a browser reads them.
    expect(plainText("<!-- <style> -->shown<style>p {}</style>")).toBe("shown")
    expect(plainText('<script>const note = "<!--"</script>shown')).toBe("shown")
    expect(["Agenda<!-- the rest is hidden", "Agenda<script>the rest is hidden", "Agenda<style>p {"].map(plainText)).toEqual([
      "Agenda",
      "Agenda",
      "Agenda"
    ])
  })

  test("reads &amp;, &lt;, &gt;, &quot;, &#39;, &nbsp; and numeric references once, after every tag is gone", () => {
    expect(plainText("Q&amp;A: 3 &lt; 5 &amp;&amp; 5 &gt; 3, &quot;soon&quot;, it&#39;s 15&nbsp;minutes")).toBe(
      `Q&A: 3 < 5 && 5 > 3, "soon", it's 15 minutes`
    )
    expect(plainText("&#8212; &#x2014; &#X2014; &#128197; &#x1F4C5;")).toBe("— — — 📅 📅")
    // A reference written out stays written out, and a tag written out stays text.
    expect(plainText("&amp;lt;b&amp;gt; &amp;nbsp; &amp;#39;")).toBe("&lt;b&gt; &nbsp; &#39;")
    expect(plainText("&lt;b&gt;ledger&lt;/b&gt; &lt;script&gt;")).toBe("<b>ledger</b> <script>")
    // Only those: a reference HTML names otherwise, or one without its semicolon, stays as it is written.
    expect(plainText("&copy; Tallybrook &amp Co")).toBe("&copy; Tallybrook &amp Co")
  })

  test("reads a reference to no character, to one past Unicode's last or to half of one as the replacement character", () => {
    expect(plainText("&#x10FFFF; &#x110000; &#xD7FF; &#xD800; &#xDFFF; &#xE000;")).toBe("\u{10FFFF} \uFFFD \uD7FF \uFFFD \uFFFD \uE000")
    expect(plainText("&#0; &#99999999999999999999;")).toBe("\uFFFD \uFFFD")
  })

  test("runs spaces together, keeps at most one empty line in a row, and trims", () => {
    expect(plainText("  Hi \t all,  \r\n\n\n\nAgenda:&nbsp;&nbsp; ledger \n  review  ")).toBe("Hi all,\n\nAgenda: ledger\nreview")
    expect(plainText("<br>One<br><br><br><br>Two<br> <br> <br>Three<br><br>")).toBe("One\n\nTwo\n\nThree")
  })

  test("keeps 10,000 characters, counted once the markup is gone, and never half of one", () => {
    expect(MOST_DESCRIPTION_CHARACTERS).toBe(10_000)
    expect(plainText("a".repeat(10_000))).toBe("a".repeat(10_000))
    expect(plainText("a".repeat(10_001))).toBe("a".repeat(10_000))
    expect(plainText(`<b>${"a".repeat(10_000)}</b>`)).toBe("a".repeat(10_000))
    // An emoji counts two, as JavaScript counts: one the cut would split is left out whole.
    expect(plainText(`${"a".repeat(9_998)}📅`)).toBe(`${"a".repeat(9_998)}📅`)
    expect(plainText(`${"a".repeat(9_999)}📅`)).toBe("a".repeat(9_999))
  })

  test("comes back unchanged where it is plain text already, an address or an email in angle brackets included", () => {
    const written = [
      "Agenda for the ledger review:",
      "1. What moved since Monday",
      "2. The rollback plan (R&D's view: 3 < 5 > 2)",
      "",
      `Plan: ${PLAN}`,
      // Outlook writes a link of a plain-text invitation as its words with the address in angle brackets.
      "Questions to Maya Okafor <maya.okafor@tallybrook.test>",
      "Join the meeting<https://meet.tallybrook.test/l/meetup-join/19%3ameeting_ledger>"
    ].join("\n")

    expect(plainText(written)).toBe(written)
    expect(plainText("")).toBe("")
  })
})

describe("a link in an invitation", () => {
  test("is its words, then its web address in brackets", () => {
    expect(plainText(`<a href="${PLAN}">Ledger write plan</a>.`)).toBe(`Ledger write plan (${PLAN}).`)
    expect(plainText(`<A HREF='${PLAN}'>plan</A>, <a class="doc" href=${PLAN} target="_blank">again</a>`)).toBe(
      `plan (${PLAN}), again (${PLAN})`
    )
    expect(plainText('<a href="http://wiki.tallybrook.test/ledger"><b>the</b> wiki</a>')).toBe(
      "the wiki (http://wiki.tallybrook.test/ledger)"
    )
    // An address is markup's text as well: its `&amp;` reads `&`, once.
    expect(plainText(`<a href="${MARKED_SEARCH}">ledger &amp;amp; core</a>`)).toBe(`ledger &amp; core (${SEARCH})`)
    expect(plainText('<a href="https://tracker.tallybrook.test/search?q=&amp;lt;b&amp;gt;">search</a>')).toBe(
      "search (https://tracker.tallybrook.test/search?q=&lt;b&gt;)"
    )
    // A link of no words keeps its address; one never closed holds the rest of the text, as a browser reads it.
    expect(plainText(`Map: <a href="${PLAN}"><img src="https://docs.tallybrook.test/map.png"></a>`)).toBe(`Map: (${PLAN})`)
    expect(plainText(`See <a href="${PLAN}">the plan`)).toBe(`See the plan (${PLAN})`)
  })

  test("is its words alone where its address is its words", () => {
    expect(plainText(`<a href="${PLAN}">${PLAN}</a>`)).toBe(PLAN)
    expect(plainText(`<a href="${PLAN}"> <b>${PLAN}</b>\n</a>`)).toBe(PLAN)
    expect(plainText(`<a href="${MARKED_SEARCH}">${MARKED_SEARCH}</a>`)).toBe(SEARCH)
  })

  test("is its words alone where its address is no web address, a javascript: one above all", () => {
    expect(plainText('<a href="javascript:alert(document.cookie)">Open the plan</a>')).toBe("Open the plan")
    const elsewhere = [
      "JavaScript:void(0)",
      " javascript:alert(1)",
      "&#106;avascript:alert(1)",
      "java&#9;script:alert(1)",
      "data:text/html;base64,PGI+cGxhbjwvYj4=",
      "mailto:maya.okafor@tallybrook.test",
      "#agenda",
      "//docs.tallybrook.test/ledger-plan",
      "ftp://files.tallybrook.test/ledger-plan",
      "https://"
    ]

    expect(elsewhere.map((address) => plainText(`<a href="${address}">plan</a>`))).toEqual(elsewhere.map(() => "plan"))
    expect(['<a name="agenda">plan</a>', "<a href>plan</a>", "<a>plan</a>"].map(plainText)).toEqual(["plan", "plan", "plan"])
  })
})
