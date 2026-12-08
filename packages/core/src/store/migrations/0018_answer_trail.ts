export const SQL = `
-- The steps of an answer's deeper search, as JSON: the searches it ran, by their words, and the items it read around. It is
-- content: it goes with the answer's text, in the same statements. Null for an answer that ran no such step, and once erased.
ALTER TABLE answer ADD COLUMN trail_json TEXT;

-- When a deeper search started by itself for the answer, and the version of the instructions it ran under. Neither holds
-- anything of what was asked or found, so both stay when the text goes: the count of the last 24 hours reads the first.
ALTER TABLE answer ADD COLUMN follow_up_at TEXT;
ALTER TABLE answer ADD COLUMN follow_up_version TEXT;
`
