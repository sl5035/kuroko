"""Dollar estimate for the proposal. Token totals per tier come from tokens.py.
Prices: USD per 1M tokens, official pricing pages checked 2026-10-24. Batch API = 50% off."""
TIERS = {  # tier: (calls, input_M, output_M, model, price_in, price_out, synchronous_share, reasoning_tokens_per_call)
    'B':        (17720, 81.9, 3.82, 'gpt-6.1-sol, answering (low effort)', 2.00, 10.00, 0.2, 300),
    # Ledger extraction per the target design: free text on the small model, strong model only for
    # candidate supersessions (~10% of batches). Structured changes (Linear updatedFrom, GitHub state) need no LLM.
    'B-ledger-small': (1728, 4.5, 0.74, 'gpt-6-luna, ledger extraction',      0.10,  0.50, 0.0,   0),
    'B-ledger-strong':( 192, 0.5, 0.08, 'gpt-6.1-sol, supersession checks',    2.00, 10.00, 0.0, 300),
    'B-small':  ( 6600,  8.5, 0.69, 'gpt-6-luna, query parsing / small',  0.10,  0.50, 0.2,   0),
    'A':        ( 4878,  6.2, 3.06, 'Gemini 3.8 Flash, rendering',        0.75,  3.75, 0.0,   0),
    'C':        ( 9840, 11.8, 1.48, 'Claude Sonnet 5.5, judge',           2.00, 10.00, 0.0,   0),
    'C-small':  (14718, 35.2, 1.85, 'Claude Haiku 5.5, checks',           0.10,  0.50, 0.0, 300),
}
total = 0.0
for tier, (calls, tin, tout, model, pin, pout, sync, rz) in TIERS.items():
    out = tout + calls * rz / 1e6
    f = sync + (1 - sync) * 0.5
    cost = tin * pin * f + out * pout * f
    total += cost
    print(f"{tier:9s} {model:38s} in {tin:5.1f}M out {out:5.2f}M  ${cost:7.2f}")
print(f"subtotal ${total:.0f}; with 20% contingency ${total*1.2:.0f}")
