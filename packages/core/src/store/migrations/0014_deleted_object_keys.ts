export const SQL = `
-- A deletion takes the key that people name its object by. A build from before left it in the row of the newest version.
UPDATE object_head SET key = NULL WHERE op = 'tombstone' AND key IS NOT NULL;
`
