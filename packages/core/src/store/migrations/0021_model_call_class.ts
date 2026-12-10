export const SQL = `
-- Who each call was for: only what Kuroko started unasked counts toward the cap. A call stored before is classed by its role, since an
-- embedding was nearly always a chunk's and every other role served a question; a row stored without a class counts, the cautious side.
ALTER TABLE model_call ADD COLUMN budget TEXT NOT NULL DEFAULT 'unprompted' CHECK (budget IN ('asked', 'unprompted'));
UPDATE model_call SET budget = 'asked' WHERE role <> 'embed';

-- What one class spent since a moment is read from this index alone, the calls a breaker turned away left out.
CREATE INDEX model_call_budget ON model_call(budget, at, cost_usd, error_code);
`
