// Runs several async generators at once and yields their events as they arrive.
// Returns the generators' return values in input order. A throw in any generator
// rejects after the others have settled, so no stage is left running in the background.
export async function* mergeGenerators(generators) {
  const results = new Array(generators.length);
  const pending = new Map();
  let failure = null;

  const pull = (i) =>
    pending.set(
      i,
      generators[i].next().then(
        (r) => ({ i, r }),
        (error) => ({ i, error })
      )
    );
  generators.forEach((_, i) => pull(i));

  while (pending.size > 0) {
    const { i, r, error } = await Promise.race(pending.values());
    pending.delete(i);
    if (error) {
      failure ??= error;
    } else if (r.done) {
      results[i] = r.value;
    } else {
      if (!failure) yield r.value;
      pull(i);
    }
  }
  if (failure) throw failure;
  return results;
}

/** Runs `items` through `makeGenerator` at most `limit` at a time (limit <= 1 is sequential). */
export async function* runLimited(items, limit, makeGenerator) {
  const out = [];
  const size = Math.max(1, limit | 0);
  for (let i = 0; i < items.length; i += size) {
    out.push(...(yield* mergeGenerators(items.slice(i, i + size).map(makeGenerator))));
  }
  return out;
}
