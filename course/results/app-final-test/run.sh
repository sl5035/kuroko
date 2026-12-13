#!/bin/sh
# The final test of the new app against the old one on 20 fresh test-set workspaces, as freeze.json fixes it.
# Usage: run.sh generate | prepare | answers | grade | test. Each stage writes its log to logs/.
set -u
# The folder that held the two checkouts, the script that hands the keys to a command, and the run.
ROOT=${ROOT:?set ROOT to the folder that holds them}
OLD=$ROOT/worktrees/dev-read
NEW=$ROOT/worktrees/remove-text-timeline
KEYS=$ROOT/product-plan-research/build-working/bin/with-keys.sh
F=$ROOT/study-runs/app/final
SEEDS="3001 3002 3003 3004 3005 3006 3007 3008 3009 3010 3011 3012 3013 3014 3015 3016 3017 3018 3019 3020"
GROUPS_OF_FOUR="3001 3005 3009 3013 3017"
mkdir -p $F/logs

every_workspace() {
  WS=""
  for s in $SEEDS; do WS="$WS --workspace $F/ws/team-$s"; done
  echo "$WS"
}

case "${1:-}" in
generate)
  # At the new commit: the test half of every pool, seeds no run has used. Copied out so both apps load the very same files.
  cd $NEW
  pnpm eval generate team test --chatter 2000 --seeds 3001-3020 > $F/logs/generate.log 2>&1
  echo "exit $?" >> $F/logs/generate.log
  mkdir -p $F/ws
  for s in $SEEDS; do cp -R $NEW/packages/evals/generated/team-test/chatter-2000/team-$s $F/ws/; done
  ;;
prepare)
  WS=$(every_workspace)
  (cd $OLD && git rev-parse HEAD > $F/logs/prepare-old.commit && $KEYS pnpm eval prepare $WS --homes $F/old --linking on \
    --concurrency 20 --limit-usd 15 > $F/logs/prepare-old.log 2>&1; echo "exit $?" >> $F/logs/prepare-old.log) &
  (cd $NEW && git rev-parse HEAD > $F/logs/prepare-new.commit && $KEYS pnpm eval prepare $WS --homes $F/new \
    --concurrency 20 --limit-usd 10 > $F/logs/prepare-new.log 2>&1; echo "exit $?" >> $F/logs/prepare-new.log) &
  wait
  ;;
answers)
  # Both apps at once, in the same layout, so that both meet the same network: five processes each, four workspaces a process.
  mkdir -p $F/a-old $F/a-new
  (cd $OLD && git rev-parse HEAD > $F/a-old/commit)
  (cd $NEW && git rev-parse HEAD > $F/a-new/commit)
  for first in $GROUPS_OF_FOUR; do
    W=""
    for s in $first $((first + 1)) $((first + 2)) $((first + 3)); do W="$W --workspace $F/ws/team-$s"; done
    (cd $OLD && $KEYS pnpm eval answers $W --homes $F/old --versions product --out $F/a-old/g-$first.jsonl \
      --concurrency 4 --limit-usd 6 > $F/logs/answers-old-$first.log 2>&1) &
    (cd $NEW && $KEYS pnpm eval answers $W --homes $F/new --versions product --out $F/a-new/g-$first.jsonl \
      --concurrency 4 --limit-usd 8 > $F/logs/answers-new-$first.log 2>&1) &
  done
  wait
  ;;
grade)
  # Each file joined by exact names, then graded by its own app's checkout: the scoring code is byte-identical at both commits.
  for side in old new; do
    D=$F/a-$side
    : > $D/$side.jsonl
    : > $D/$side.jsonl.evidence.jsonl
    for first in $GROUPS_OF_FOUR; do
      cat $D/g-$first.jsonl >> $D/$side.jsonl
      if [ -f $D/g-$first.jsonl.evidence.jsonl ]; then cat $D/g-$first.jsonl.evidence.jsonl >> $D/$side.jsonl.evidence.jsonl; fi
    done
    cp $D/g-3001.jsonl.meta.json $D/$side.jsonl.meta.json
  done
  WS=$(every_workspace)
  (cd $OLD && $KEYS pnpm eval grade $F/a-old/old.jsonl $WS --limit-usd 8 > $F/logs/grade-old.log 2>&1; echo "exit $?" >> $F/logs/grade-old.log) &
  (cd $NEW && $KEYS pnpm eval grade $F/a-new/new.jsonl $WS --limit-usd 8 > $F/logs/grade-new.log 2>&1; echo "exit $?" >> $F/logs/grade-new.log) &
  wait
  ;;
test)
  WS=$(every_workspace)
  python3 -I $F/final_test.py --old $F/a-old/old.jsonl --new $F/a-new/new.jsonl --workspaces $F/ws --seeds 3001-3020 \
    --out $F/result --old-homes $F/old --new-homes $F/new > $F/logs/final-test.log 2>&1
  echo "exit $?" >> $F/logs/final-test.log
  (cd $OLD && pnpm eval analyze $F/a-old/old.jsonl $WS --out $F/result/analysis-old > $F/logs/analyze-old.log 2>&1)
  (cd $NEW && pnpm eval analyze $F/a-new/new.jsonl $WS --out $F/result/analysis-new > $F/logs/analyze-new.log 2>&1)
  ;;
*)
  echo "usage: run.sh generate | prepare | answers | grade | test" >&2
  exit 2
  ;;
esac
