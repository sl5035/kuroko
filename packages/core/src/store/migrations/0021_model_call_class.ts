export const SQL = `
-- Who each call was for: the user, who asked for it, or Kuroko, which started it unasked. Only the second counts toward the
-- cap on what Kuroko spends by itself. A call stored before is taken for the work its role did then: an embedding was nearly
-- always a chunk's, and every other role served a question. A row stored without a class is counted, the cautious side.
ALTER TABLE model_call ADD COLUMN budget TEXT NOT NULL DEFAULT 'unprompted' CHECK (budget IN ('asked', 'unprompted'));
UPDATE model_call SET budget = 'asked' WHERE role <> 'embed';

-- What one class spent since a moment is read from this index alone, the calls a breaker turned away left out.
CREATE INDEX model_call_budget ON model_call(budget, at, cost_usd, error_code);
`
