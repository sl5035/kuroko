# Why timeline-full fails the stale-container questions (test seeds 2001 to 2010)

Made on 2026-12-12, after the run, from copies of the test homes opened read only, with no model calls. Exploratory: it explains the result and decides nothing.

## The slice

40 stale-container primary questions in 2001 to 2010. timeline-full 5 right, 35 wrong. Against rag-wide it lost 20 (8 chat, 12 meeting) and won 0.

- In 33 of 35 wrong answers timeline-full gave the re-saved document's value.
- The document's old section was among timeline-full's 8 hits in 40 of 40, dated by its last save, always after the change.
- timeline-full's pack has no "[first written]" line days. `shown.ts` adds them for line-days, wide-line-days and wide-pack, not for pack (checked by hand).
- The timeline's own dating of document claims is right (all 10 document claims dated by the line's first-written day).

| Version (same 8 hits) | Line days | Records | Right |
|---|---|---|---|
| rag-history-new | no | no | 0/40 |
| timeline-full | no | yes | 5/40 |
| rag-lines | yes | no | 16/40 |

rag-wide is right exactly when the change is among its wider hits (25 of 25, 0 of 15). wide-full against rag-wide here: won 1, lost 0.

## Causes of timeline-full's state per question

| Cause | Wrong chat | Wrong meeting | Right chat | Right meeting |
|---|---|---|---|---|
| (a) change never read, document also unread | 8 | 12 | 0 | 0 |
| (a) change never read, document read on its own topic | 4 | 0 | 0 | 1 |
| (b) both read, different topics | 2 | 0 | 0 | 0 |
| (c) same topic, written document stays in force | 0 | 1 | 0 | 1 |
| (c-ok) same topic, document marked superseded | 0 | 0 | 1 | 0 |
| (d1) change read, document's statement never read | 2 | 6 | 0 | 2 |

The 20 losses: (a) 15, (d1) 4, (c) 1. The change was read in 15 of 40, the document's statement in 10 of 40, both on one topic in 3, the document marked superseded in 1 (answered right).

## Cases

1. team-2005, access token lifetime, (a), chat. Gold 12 hours, document says 8 hours (first written 2026-07-21, saved 2026-10-05). "12 hours, starting today." in chat on 2026-09-24 produced no claim. timeline-full saw both, no record, no mark, answered 8 hours. rag-wide had the change at position 2 and the line day, answered 12 hours.
2. team-2003, retry cap of a failed build job, (a) with document read. Gold 5, document 3. The correction in chat produced no claim. The record said the document's 3 was "the latest read". Answered 3. wide-full, same record plus line days, answered 5.
3. team-2002, page repeat interval, (c), meeting. Gold 5 minutes, document 30. All read on one topic: 30 stays (speech never ends what was written), 5 minutes became a proposal that a later narrower spoken line closed. Record omitted the 5-minute decision. Answered 30 minutes. Only loss where tier rules decide.
4. team-2008, signup steps, (d1), meeting. Gold 5, document 8 never read. Record showed only "proposal ... not written down yet: Let's change it to 5". The unmarked document saved two days later said 8. Answered 8.

Contrast: team-2008 webhook retry cap. The document named the chat decision, verdict supersedes, document marked superseded, answered right where rag-lines was wrong.

## Beyond the slice (all 360 primary questions, 2001 to 2010)

- timeline-full gives a replaced value in 154 (0.43), rag-wide in 93 (0.26). The stale container is 20 of that gap of 61.
- In 37 of the 58 non-stale questions where timeline-full gave a replaced value and rag-wide was right, the change was outside the 8 hits.
- On the same hits, records win 24 and lose 24 against no records. In 14 of the 24 losses the newest written change was shown as a proposal "not taken as the decision" beside an older value marked "the latest read": the conflicts verdict branch. Verdict model said conflicts 39 times and supersedes 47 times across the ten homes.

## Uncertain

- Cause (a) rests on matching quotes in stored replies, stored by hash without the request.
- Replaced-value counts use an approximation of the analysis's rule for an answer that holds a value.
- Searches are not stored, so a missed topic search cannot be told from one never asked.
