# Related work: citation check

Checked on 2026-12-12 against the full text of each paper on arXiv (PDF of the version named below), plus the ACL Anthology and Crossref for venues and the released LongMemEval data for question counts. Every figure below was read in the paper itself. Nothing was filled from memory.

Versions read: Zep v1, Mem0 v1, MemoryAgentBench v4 (v1 compared), MEMTRACK v1, Presentation Not Mechanism v1, Stale Misattributed or Late v1, HaluMem v3 (v1 compared), 2606.26511 v1, 2608.20685 v1, HoH v3, MEME v3, LongMemEval v2, LightMem v4, BEAM v2.

All 14 arXiv numbers point to the paper the report meant.

## Verdicts at a glance

| # | Paper | Verdict |
|---|---|---|
| 1 | Zep | Right |
| 2 | Mem0 | Right |
| 3 | MemoryAgentBench | Right, but only for v4 (ICLR 2026). v1 had no Zep and different numbers |
| 4 | MEMTRACK | Right |
| 5 | Presentation, Not Mechanism | Reword: the +0.182 is on one slice, and the residual is +0.025 or +0.021 depending on the judge |
| 6 | Stale, Misattributed, or Late | Right, reword to say it is a synthetic benchmark measuring what reaches the prompt |
| 7 | HaluMem | Wrong range: 5% to 62% (Medium), 1% to 65% (Long). Not all "commercial" |
| 8 | MemStrata pair | Right figures, reword: the 44% set was set aside by the author, and RAG won on it |
| 9 | HoH | Right |
| 10 | MEME | Right. Tracking asks for the whole history, not only the latest value |
| 11 | LongMemEval | Right, except the "about 77 full context" figure is not in the LongMemEval paper. It is GPT-4o-mini, from Zep and LightMem |
| 12 | LightMem, BEAM | Both bear on updated facts (details below) |

## Claim 1. Zep (arXiv 2501.13956)

Setting: LongMemEval_S (about 115K tokens per conversation). Graph built with gpt-4o-mini-2024-07-18. Answers by gpt-4o-mini-2024-07-18 or gpt-4o-2024-11-20. GPT-4o judge. Experiments run December 2024 to January 2025.

| Claim | Verdict | Exact figure | Where | Corrected wording |
|---|---|---|---|---|
| GPT-4o: full context 60.2% vs Zep 71.2% | Right | 60.2% vs 71.2% (gpt-4o). gpt-4o-mini: 55.4% vs 63.8% | Table 2, Section 4.3.2 | With GPT-4o, Zep scored 71.2% against 60.2% for the full conversation |
| Knowledge update 78.2 vs 83.3 | Right | 78.2% vs 83.3% (gpt-4o) | Table 3, Section 4.3.2 | Unchanged |
| GPT-4o-mini 76.9 vs 74.4 | Right | 76.9% full context vs 74.4% Zep. Zep is lower here | Table 3 | With GPT-4o-mini, Zep was slightly worse than full context on knowledge updates (74.4% vs 76.9%) |
| Temporal reasoning 45.1 to 62.4 | Right | 45.1% to 62.4% with gpt-4o (36.5% to 54.1% with gpt-4o-mini) | Table 3 | Say it is with GPT-4o |
| Latency 28.9 s to 2.58 s | Right | 28.9 s to 2.58 s with gpt-4o. Context 115k to 1.6k tokens | Table 2 | Unchanged, add "with GPT-4o" |
| No RAG baseline | Right | LongMemEval baseline is full context only. The DMR table compares recursive summarization, conversation summaries, MemGPT and full conversation. No chunk-retrieval baseline anywhere | Tables 1 and 2, Section 4 | Zep was compared only with reading the whole conversation, never with plain retrieval |

Also worth saying: this is the vendor's own paper, one arXiv version, not peer reviewed. The headline "up to 18.5%" is a relative gain (11.0 points).

## Claim 2. Mem0 (arXiv 2504.19413, ECAI 2025)

Setting: LoCoMo (10 conversations, about 26,000 tokens each). gpt-4o-mini for all methods. Score is LLM-as-a-Judge (J), overall.

| Claim | Verdict | Exact figure | Where | Corrected wording |
|---|---|---|---|---|
| Full context 72.90 | Right | 72.90 ± 0.19% | Table 2, Section 4.3 | Unchanged |
| Mem0 with graph 68.44 | Right | Mem0g 68.44 ± 0.17%, plain Mem0 66.88 ± 0.15% | Table 2 | Unchanged |
| Best RAG 60.97 | Right | 60.97 ± 0.20%, k = 2 chunks of 256 tokens, text-embedding-3-small. RAG was only tried with k = 1 or 2 | Table 2, Section 3 | The best retrieval setting tried (two 256-token chunks) scored 60.97 |
| Mem0's gain is latency and tokens | Right | p95 total latency 17.117 s (full context) vs 1.440 s (Mem0) and 2.590 s (Mem0g). Context 26,031 vs 1,764 and 3,616 tokens | Table 2, Sections 4.3 and 4.4 | Mem0 does not beat full context on accuracy. Its win is speed and cost |

Note: LoCoMo has no knowledge-update category (single-hop, multi-hop, temporal, open-domain). This is also a vendor paper.

## Claim 3. MemoryAgentBench (arXiv 2507.05257, ICLR 2026)

Setting: RAG and memory agents use GPT-4o-mini as backbone. Numbers are from v4 (28 June 2026), which carries the ICLR 2026 header. v1 (July 2025) had no Zep row and BM25 scored 56.0 on single-hop FactConsolidation. Cite v4.

| Claim | Verdict | Exact figure | Where | Corrected wording |
|---|---|---|---|---|
| BM25 beats Zep and Mem0 on its LongMemEval split | Right | LME(S*): BM25 45.3, Zep 38.3, Mem0 36.0. But dense retrievers did better: text-embedding-3-large 50.3, HippoRAG-v2 50.7 | Table 3, Section 4.2 | On their LongMemEval rebuild (5 dialogues of about 355K tokens, 300 questions), plain BM25 beat Zep and Mem0, though embedding retrieval beat BM25 |
| Single-hop FactConsolidation: BM25 48, Mem0 18, Zep 7 | Right | FC-SH at 262K tokens: BM25 48.0, Mem0 18.0, Zep 7.0 (GPT-4o long context 60.0, HippoRAG-v2 54.0) | Table 3 | Unchanged |
| GPT-4o 88 to 60 between 32K and 262K | Right | 88.0 (32K), 85.0 (64K), 60.0 (262K). Also 92.0 at 6K | Table 10 (Appendix), Table 5 | Unchanged |

How FactConsolidation works (Section 3.1, Appendix): counterfactual edit pairs from MQuAKE, the rewritten fact placed after the original, each fact sentence numbered in order, and the prompt says to prefer later information. So the order cue is explicit.

## Claim 4. MEMTRACK (arXiv 2510.01353, NeurIPS 2025 SEA workshop)

| Claim | Verdict | Exact figure | Where | Corrected wording |
|---|---|---|---|---|
| Slack, Linear and Git timelines with conflicts | Right | 47 instances, each a time-ordered timeline across Slack, Linear and Git (Gitea) with noisy, conflicting, cross-referring events | Abstract, Section 3 | Unchanged |
| GPT-5 about 0.60 alike with no memory, Mem0, Zep | Right | Correctness 0.601 (no memory), 0.610 (Mem0), 0.601 (Zep), averaged over 5 runs. Gemini-2.5-Pro 0.144, 0.118, 0.140 | Table 3, Section 5.1 | Unchanged |

## Claim 5. Presentation, Not Mechanism (arXiv 2607.16019)

Setting: ESR-Bench. Answers from several model families, judged by DeepSeek-V3 and checked with an out-of-family MiniMax-M2.5 judge. Baseline GraphRAG+abstain sees the same extracted facts and timestamps but has no supersession edges.

| Claim | Verdict | Exact figure | Where | Corrected wording |
|---|---|---|---|---|
| Revision ledger on 2,907 questions including GitHub issue histories | Right | 2,907 = GitHub 1,698 + Wiki 848 + MultiRepo 252 + DyKnow 109 | Table 1, Section 3 | Unchanged |
| +0.182 shrinks to about +0.02 under a same-layout control | Reword | +0.182 (95% CI +0.134 to +0.230, 439 paired items) is on the "reverted-revert" slice only. Under the render-matched control, layout accounts for +0.159 and the ledger mechanism for +0.025 (CI -0.005 to +0.057, DeepSeek-V3 judge) or +0.021 (MiniMax judge) | Section 4.1, Table 2 | On the hardest slice the ledger beat a flat baseline by 0.182, but when the baseline was given the same layout, the ledger's own logic added only about 0.02, not distinguishable from zero |
| (not in the claim, but relevant) | | Coarse edge invalidation adds +0.087 over the control and beats the fine ledger by 0.084 | Section 4.1 and 4.2 | Simply marking old facts invalid was the one mechanism that helped |

## Claim 6. Stale, Misattributed, or Late (arXiv 2610.10265)

Setting: a synthetic controlled benchmark, 5 seeded instances, 1,200 queries, 160 revision chains per instance, 80% of chains revised, 800-character memory block. The paper measures what reaches the prompt, not final answers. Preprint under review.

| Claim | Verdict | Exact figure | Where | Corrected wording |
|---|---|---|---|---|
| With no update resolution 70.3% of prompts showed a replaced value | Right, add setting | Keyless store, B = 800: stale 0.703 (CI 0.654 to 0.749). At B = 240: 0.446 | Table 1, Section 7.1 | On a synthetic benchmark where most facts change, 70.3% of memory blocks contained an outdated value when nothing resolved updates |
| Serving only the current value removed that | Right | 0 of 1,200 keyed prompts (upper bound 0.005), given correct keys | Table 1, Section 7.1 | Unchanged, add "when every revision had the right key" |
| The hard part was filing a revision under the right key | Right | LLM key assigners: key recall above 0.98 on paraphrased text but worse clean retrieval than the rule extractor. On 32 LongMemEval knowledge-update questions, merge recall at most 0.062, stale exposure 0.594 to 0.719 | Sections 7.2 and 7.4, Table 4 | Unchanged |

## Claim 7. HaluMem (arXiv 2511.03506)

Setting: HaluMem-Medium and HaluMem-Long, GPT-4o as evaluator. Six systems in v3: Mem0, Mem0-Graph, Memobase, MemOS, Supermemory, Zep. v1 had only four (no MemOS, no Zep). Six of the nine authors list MemTensor, the company behind MemOS, which scored best.

| Claim | Verdict | Exact figure | Where | Corrected wording |
|---|---|---|---|---|
| Commercial memory systems applied 16% to 62% of updates correctly | Wrong | Memory updating correct rate, Medium: Memobase 5.20%, Supermemory 16.37%, Mem0-Graph 24.50%, Mem0 25.50%, Zep 47.28%, MemOS 62.11%. Long: Mem0 1.45%, Mem0-Graph 1.47%, Memobase 4.10%, Supermemory 17.01%, Zep 37.35%, MemOS 65.25% | Table 3, Section 6.2.1 | Six memory systems (open source and hosted) applied between 5% and 62% of updates correctly on HaluMem-Medium, and between 1% and 65% on HaluMem-Long |
| Most errors were missed updates | Right | Omission rate on Medium 37.48% (MemOS) to 94.25% (Memobase), above 50% for most. Hallucination rate below 2% for all | Table 3, Section 6.2.1 | Most failures were updates that never happened, usually because the earlier fact was never stored |

## Claim 8. MemStrata papers (arXiv 2606.26511 and 2608.20685)

Both are single-author papers by the developer of MemStrata (affiliation in 2608.20685: MemStrata.dev, Called It Inc.). Both use one local model, Qwen2.5-Coder-7B, with Qwen2.5-Coder-3B judges. The title of 2606.26511 is "Temporal Validity in Retrieval Memory: Eliminating Stale-Fact Errors for AI Agents over Evolving Knowledge".

| Claim | Verdict | Exact figure | Where | Corrected wording |
|---|---|---|---|---|
| 2606.26511: about 97% of replacements found on templated text | Right, reword | "∼97% supersession", the triple extractor keying templated, single-value statements (97% clean supersession on code_mutation) | Section 7 (Limitations), Appendix B.8 | Its fact extractor caught about 97% of changes when they were written from templates |
| about 44% on natural wording | Right, reword | "∼44%" on the free-prose fair_contradiction set. The author set this set aside as "a flawed ruler", and on it MemStrata scored 0.62 against 0.74 for LLM-reranked RAG | Section 7, Appendix B.8 | On free prose it caught only about 44%, and there plain retrieval with reranking did better than the key-replacing store |
| 2608.20685: key-replacing store on code facts, 130 changes from GitHub fixes | Right | 130 clean single-value changes out of 707 SWE-bench Lite and Verified issues (18.4%). A change was kept only if MemStrata's own extractor keyed both statements identically | Abstract, Section 3.2 | Add that the 130 were chosen with the system's own extractor |
| 0.91 vs 0.57 to 0.59 for RAG | Right | Abstention allowed: 0.908 vs 0.569 (cosine RAG) and 0.585 (reranked RAG). Forced to answer: 0.985 vs 0.615 and 0.592. Stale answers when forced: 36.1% and 37.7% vs about 0 | Table 1, Section 5 | Unchanged |
| RAG baselines were shown no dates | Right, reword | The two statements differ only in the value, carry no dates or recency words, and "the only signal of currency is order, which only a temporal mechanism can exploit". No time or order cue is described for the RAG arms. 2606.26511 says the same ("Ingestion order proxies time") | Section 3.2 of 2608.20685, Section 7 of 2606.26511 | The retrieval baselines got no dates and no order, so they had no way to tell old from new |

## Claim 9. HoH (arXiv 2503.04800, ACL 2025)

| Claim | Verdict | Exact figure | Where | Corrected wording |
|---|---|---|---|---|
| Outdated information beside current harms RAG answers | Right | "at least 20% performance drop in mainstream LLMs" when outdated text is present even if current text is retrieved, some models worse than random (-2.77%). One outdated passage: Llama-3.1-70B perfect answers drop by over 10%, harmful answers rise by up to 11%, overall score falls by more than 24%. Six off-topic passages change scores by under 2% | Introduction, Section 5.2, Tables 4 and 5 | Unchanged. If a number is wanted, "at least a 20% drop" |

## Claim 10. MEME (arXiv 2605.12477)

Setting: v3 (27 November 2026). All systems use gpt-4.1-mini for both memory work and answering. GPT-4o judge.

| Claim | Verdict | Exact figure | Where | Corrected wording |
|---|---|---|---|---|
| 100 episodes, half about a software project | Right | 50 Personal Life, 50 Software Project. 684 post-change questions | Section 3.2, Table 7 | Unchanged |
| About 35K tokens per episode | Right | "∼35K tokens of dialogue context" (32K of filler) | Section 3.2, Table 7 | Unchanged |
| "Tracking" task | Right, clarify | Tracking "reconstructs the full revision history of a single evolving entity in chronological order" | Section 3.1 | Tracking asks for every past value in order, not just the latest one |
| Full context 0.69, embedding search 0.46, Mem0 0.43, agent over files 0.77 | Right | Tracking: in-context gpt-4.1-mini 0.69, text-embedding-3-small 0.46, Mem0 0.43, MD-flat 0.77. Also BM25 0.16, Graphiti 0.04, Karpathy Wiki 0.27 | Table 2, Section 4 | "Agent over files" is MD-flat, the authors' single-markdown-file agent. The other file agent scored 0.27 |

## Claim 11. LongMemEval (arXiv 2410.10813, ICLR 2025)

| Claim | Verdict | Exact figure | Where | Corrected wording |
|---|---|---|---|---|
| LongMemEval-S | Right | LongMemEval_S and LongMemEval_M are the two standard settings | Section 3.2 | Unchanged |
| 78 knowledge-update and 133 temporal-reasoning questions | Right | The paper prints only shares (16% and 27%, Figure 9a). Counting the released 500 questions gives 78 knowledge-update (6 of them abstention) and 133 temporal-reasoning (6 abstention). LightMem Table 7 prints the same counts | Appendix Figure 9a, released data | Unchanged |
| About 115K tokens per question | Right | "∼115k tokens/question" | Section 3.2 | Unchanged |
| MIT licence | Right | Paper: "In the data release, we plan to use an MIT license." The released dataset and the code repository are MIT. Source chats: ShareGPT (Apache 2.0), UltraChat (MIT) | Ethics statement, dataset card | Unchanged |
| Full context about 77 on knowledge updates | Reword | Not in the LongMemEval paper, which gives only overall full-context accuracy (GPT-4o 0.606, or 0.640 with Chain-of-Note, against 0.870 and 0.924 with only the evidence sessions). 76.9% with GPT-4o-mini is in Zep Table 3. 76.92 with GPT-4o-mini (and with Qwen3-30B-A3B) is in LightMem Table 7. With GPT-4o it is 78.2% (Zep) | LongMemEval Figure 3b, Zep Table 3, LightMem Appendix C.2 Table 7 | Reading the whole history, GPT-4o-mini answers about 77% of knowledge-update questions (60 of 78), as reported by Zep and LightMem |

Note: the authors replaced the dataset with a cleaned version in September 2025. Results from before then (Zep, the paper itself) used the original.

## Claim 12. LightMem and BEAM

| Paper | What it is | Does it bear on updated facts? | Figure and location |
|---|---|---|---|
| LightMem (arXiv 2510.18866, ICLR 2026) | A memory system in three stages (cheap filtering, topic-grouped short-term summaries, long-term store) that moves memory updates to an offline "sleep-time" pass | Yes, partly. Its offline update lets only later-timestamped entries update earlier ones, and it reports knowledge-update accuracy | LongMemEval-S, GPT-4o-mini, knowledge update: LightMem 83.12, full text 76.92, naive RAG 67.95, Mem0 70.12 (Appendix C.2, Table 7). Update rule in Section 3.3 |
| BEAM (arXiv 2510.27246, ICLR 2026) | A benchmark of 100 generated conversations up to 10M tokens with 2,000 questions over ten memory abilities, plus a memory method called LIGHT | Yes. Two of the ten abilities are knowledge update and contradiction resolution, and coding is one of the domains | At 100K tokens, contradiction resolution is 0.006 to 0.050 for every model and method, knowledge update 0.125 to 0.450 (Table 1) |

## Related-work paragraphs

**Zep.** Rasmussen et al. (2025) store conversation facts in a knowledge graph whose edges carry validity dates, so a newer fact can close an older one. On LongMemEval_S with GPT-4o, Zep answered 71.2% of questions against 60.2% for reading the whole conversation, rose from 78.2% to 83.3% on knowledge updates, and cut answer latency from 28.9 s to 2.58 s. With GPT-4o-mini it was slightly worse than full context on knowledge updates (74.4% against 76.9%). The paper compares Zep only with full context, never with plain retrieval over chunks, and it is the vendor's own unreviewed report.

**Mem0.** Chhikara et al. (2025) extract short facts from a conversation and add, update or delete them as new turns arrive. On LoCoMo with GPT-4o-mini, reading the full conversation scored highest (72.90), ahead of Mem0 with a graph (68.44), plain Mem0 (66.88) and the best retrieval setting tried (60.97). Mem0's advantage is cost. Its p95 latency was 1.44 s against 17.1 s for full context, with about 1,800 tokens of context instead of 26,000. LoCoMo has no question type about changed facts, so this paper says little about updates.

**MemoryAgentBench.** Hu, Wang and McAuley (2026) turn long-context datasets into step-by-step conversations and test four memory skills, one of which is forgetting outdated facts. In their FactConsolidation task a rewritten fact follows the original and the model should answer with the later one. At 262K tokens, BM25 retrieval scored 48 on single-hop questions while Mem0 scored 18 and Zep 7. GPT-4o reading everything fell from 88 at 32K tokens to 60 at 262K. On their LongMemEval rebuild BM25 (45.3) also beat Zep (38.3) and Mem0 (36.0). These figures are from the ICLR 2026 version. The first arXiv version did not include Zep.

**MEMTRACK.** Deshpande et al. (2025) build 47 workplace timelines that interleave Slack messages, Linear tickets and Git events, with conflicting and cross-referring information. GPT-5 reached a correctness of about 0.60 whether it had no memory (0.601), Mem0 (0.610) or Zep (0.601). Adding a memory layer did not help on changing workplace facts.

**Presentation, Not Mechanism.** Jiang et al. (2026) test a fine-grained revision ledger on 2,907 questions drawn from GitHub issue histories, multi-repository issues, Wikipedia revisions and a temporal knowledge set. On the hardest slice the ledger beat a flat baseline by 0.182. When the baseline was given the same layout without the revision logic, the ledger's own logic added only 0.025 (0.021 with a second judge), which is not distinguishable from zero. Simply marking superseded facts as invalid was the one mechanism that helped. The lesson for any comparison of memory designs is to hold the prompt layout fixed.

**Stale, Misattributed, or Late.** Deng and Sinchaisri (2026) look at what a memory puts into the prompt before the model answers. On their synthetic benchmark, where most facts change, 70.3% of memory blocks contained an outdated value when nothing resolved updates. Keeping only the current value of each keyed fact removed every observed case. The hard step was giving a revision the same key as the fact it replaces. On real LongMemEval knowledge updates, model-assigned keys matched across the two turns in at most 6% of cases.

**HaluMem.** Chen et al. (2025) score memory systems on extraction, updating and question answering separately. Six systems applied between 5% and 62% of updates correctly on HaluMem-Medium, and between 1% and 65% on HaluMem-Long. Most failures were missed updates rather than wrong ones, mostly because the earlier fact had never been stored. The best system, MemOS, comes from MemTensor, where six of the nine authors work.

**MemStrata (synthetic).** Yadav (2026a) adds a store that replaces a fact's value when a new statement has the same subject and relation, and compares it with retrieval on small templated tests of code renames, configuration changes, version bumps and API changes. It scored 0.95 to 1.00 on changed facts against 0.20 to 0.47 for retrieval. Its extractor caught about 97% of changes in templated text but only about 44% in free prose, and on that free-prose set the author excluded, retrieval with reranking did better (0.74 against 0.62).

**MemStrata (GitHub fixes).** Yadav (2026b) repeats the test on 130 single-value changes taken from 707 SWE-bench issues and reports 0.91 accuracy against 0.57 to 0.59 for retrieval. The changes were kept only if the system's own extractor could key them, and the statements carried no dates, so the retrieval baselines had no way to tell old from new. Both MemStrata papers use one 7B local model and come from the system's developer.

**HoH.** Ouyang et al. (2025) build a question set from real fact changes and measure how outdated passages affect retrieval-augmented answers. Outdated text beside the current text cut performance by at least 20% in mainstream models. A single outdated passage hurt far more than six unrelated ones and raised the share of harmful answers. Search that weighs recency still placed outdated text in the top five about half the time.

**MEME.** Jung et al. (2026) test memory on 100 generated episodes of about 35K tokens, half about a software project. Its Tracking task asks for every past value of one fact in order. With gpt-4.1-mini, a simple agent that keeps facts in one markdown file scored 0.77 on Tracking, reading the full episode 0.69, embedding search 0.46 and Mem0 0.43. All systems failed almost completely on questions where a change implies a second change.

**LongMemEval.** Wu et al. (2025) offer 500 questions over long chat histories, about 115K tokens each in the LongMemEval_S setting, released under the MIT licence. It includes 78 knowledge-update questions and 133 temporal-reasoning questions. In the paper, GPT-4o reading the full history answered 60.6% overall against 87.0% with only the relevant sessions. Reading the full history, GPT-4o-mini answers about 77% of knowledge-update questions, as reported by Zep and by LightMem.

**LightMem.** Fang et al. (2026) cut the cost of a memory system by filtering input, summarising by topic and moving memory updates to an offline pass where only newer entries may update older ones. On LongMemEval_S knowledge-update questions with GPT-4o-mini it reports 83.1, against 76.9 for the full text and 68.0 for plain retrieval.

**BEAM.** Tavakoli et al. (2026) generate 100 conversations up to 10M tokens, including coding projects, with 2,000 questions over ten memory skills. Two of these skills are knowledge update and contradiction resolution. Every model and method scored close to zero on contradiction resolution, and at most 0.45 on knowledge update at 100K tokens.

## Added 2026-12-15

Each paper below was checked against the arXiv API (title, authors, and the comments field for the venue) and its abstract. The report quotes no figure from any of them, only the claim in the second column. Papers whose arXiv record names no venue are cited as arXiv preprints.

| Paper | What the report says | Where it was checked |
|---|---|---|
| Generative Agents (arXiv 2304.03442, UIST 2023) | Ranks memories by recency, importance and relevance | Section 4.1 of the paper ("combines relevance, recency, and importance"). Venue and DOI 10.1145/3586183.3606763 on Crossref |
| MemGPT (arXiv 2310.08560) | Moves memory in and out of a limited context the way an operating system pages memory | Abstract: "virtual context management ... data movement between fast and slow memory" |
| Li et al., RAG or Long-Context LLMs? (arXiv 2407.16833, EMNLP 2024 Industry) | Given enough resources, reading a long context beats RAG, at a much higher cost | Abstract: "when resourced sufficiently, LC consistently outperforms RAG ... RAG's significantly lower cost remains a distinct advantage" |
| Longpre et al., Entity-Based Knowledge Conflicts (arXiv 2109.05052, EMNLP 2021) | Question answering models leaned on memorized answers | Abstract: "we measure their over-reliance on memorized information" |
| Xie et al., Adaptive Chameleon or Stubborn Sloth (arXiv 2305.13300, ICLR 2024) | LLMs can be highly receptive to evidence that contradicts their training | Abstract: "LLMs can be highly receptive to external evidence even when that conflicts with their parametric memory" |
| TimeQA, Chen et al. (arXiv 2108.06314, NeurIPS 2021 Datasets and Benchmarks) | A benchmark of time-sensitive questions | Abstract |
| SituatedQA, Zhang and Choi (arXiv 2109.06157, EMNLP 2021) | Asks for the answer given when the question is asked | Abstract: "produce the correct answer to a question given the temporal or geographical context" |
| FreshLLMs, Vu et al. (arXiv 2310.03214) | A benchmark of fast-changing knowledge of the world | Abstract: FreshQA "questions that require fast-changing world knowledge" |
| GraphRAG, Edge et al. (arXiv 2404.16130) | Builds a graph of entities with summaries of their communities, and answers from text a model wrote at ingest | Abstract: an LLM derives an entity graph and pregenerates community summaries, which generate partial responses |
| RAPTOR, Sarthi et al. (arXiv 2401.18059) | Builds a tree of recursive summaries, and retrieves from it | Abstract: "recursively embedding, clustering, and summarizing chunks ... retrieves from this tree" |
| Panickssery et al., LLM Evaluators Recognize and Favor Their Own Generations (arXiv 2404.13076) | Judges prefer their own model's writing | Abstract: "an LLM evaluator scores its own outputs higher than others'" |

The methods of statistics cited for the analysis: McNemar (1947, Psychometrika 12(2), DOI 10.1007/BF02295996), Wilson (1927, JASA 22(158), DOI 10.1080/01621459.1927.10502953) and Cohen (1960, Educational and Psychological Measurement 20(1), DOI 10.1177/001316446002000104), each on Crossref. Holm (1979, Scandinavian Journal of Statistics 6(2), 65 to 70) has no DOI and was checked against its JSTOR record. Efron and Tibshirani's book was published by Chapman and Hall in 1993.

## Added 2026-12-15, second pass

Checked the same way, against the arXiv API (title, authors, comments field) and each abstract. The report quotes no figure from any of them. The two papers whose arXiv record names no venue, and the survey, are cited as arXiv preprints.

| Paper | What the report says | Where it was checked |
|---|---|---|
| DPR, Karpukhin et al. (arXiv 2004.04906, EMNLP 2020) | Cited for dense retrieval | Abstract: "retrieval can be practically implemented using dense representations alone" |
| Snodgrass and Ahn, A Taxonomy of Time in Databases (SIGMOD 1985, pages 236 to 246) | Temporal databases call the two clocks valid time and transaction time | Crossref, DOI 10.1145/318898.318921 (its title field drops the word "in"), and the authors' own copy of the paper, which names both times |
| Xu et al., Knowledge Conflicts for LLMs: A Survey (arXiv 2403.08319) | Two values in the context that disagree are what the survey calls an inter-context conflict | Abstract: "three categories of knowledge conflicts: context-memory, inter-context, and intra-memory conflict" |
| StreamingQA, Liška et al. (arXiv 2205.11388) | Asks for the answer at a given time | Abstract: "questions asked on a given date, to be answered from 14 years of time-stamped news articles" |
| RealTime QA, Kasai et al. (arXiv 2207.13332) | Asks about fast-changing knowledge of the world | Abstract: "inquires about the current world ... weekly in this version" |
| QMSum, Zhong et al. (arXiv 2104.05938, NAACL 2021) | Asks for summaries of a meeting in answer to a query, within one meeting | Abstract: "models have to select and summarize relevant spans of meetings in response to a query", 1,808 query-summary pairs over 232 meetings |
| MeetingBank, Hu et al. (arXiv 2305.17529, ACL 2023) | A benchmark for summarizing city council meetings, within one meeting | Abstract: "a new benchmark dataset of city council meetings", with minutes aligned to segments of each meeting |

The MemStrata sentence now also says that both of its papers are preprints by the system's developer, as Claim 8 above records. The Zep sentence now says that its GPT-4o-mini figures are on the questions about updated knowledge, as Claim 1 above records.
