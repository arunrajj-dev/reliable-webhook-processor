export class Metrics {
  readonly counts: Record<string, number> = {};
  increment(name: string) {
    this.counts[name] = (this.counts[name] ?? 0) + 1;
  }
}

export function log(
  action: string,
  fields: Record<string, string | number> = {},
) {
  console.log(
    JSON.stringify({ time: new Date().toISOString(), action, ...fields }),
  );
}
