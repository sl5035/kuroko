export const SQL = `
-- What the check of each line of an answer came to, beside the text: the line's number, its kind, its state and the reason.
-- It holds none of what a line says. Null for an answer with no line, and for one stored before lines were checked.
ALTER TABLE answer ADD COLUMN lines_json TEXT;

-- The version of the instructions those lines were checked under, as prompt_version holds that of the answer's own.
-- It says nothing of the lines, and stays when they are erased. Null where lines_json is null for want of a line.
ALTER TABLE answer ADD COLUMN check_version TEXT;
`
