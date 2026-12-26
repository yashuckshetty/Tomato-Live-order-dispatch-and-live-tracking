/** Measures how many location pings per second the running server takes. About 15 seconds. */
import { actors, latencies, percentile, ping, randomPlace } from './client.js';

const at = randomPlace();
const { riders } = await actors(at, 500, 0, 0);
for (const parallel of [20, 100]) {
  latencies.length = 0;
  let bad = 0;
  const end = Date.now() + 6000;
  await Promise.all(
    Array.from({ length: parallel }, async (_, i) => {
      for (let n = i; Date.now() < end; n += parallel) {
        const res = await ping(riders[n % riders.length], { lat: at.lat + Math.random() / 100, lng: at.lng });
        if (res.status !== 200) bad++;
      }
    }),
  );
  console.log(`${parallel} parallel clients: ${Math.round(latencies.length / 6)} pings/s, p50 ${percentile(latencies, 0.5)} ms, p95 ${percentile(latencies, 0.95)} ms, errors ${bad}`);
}
