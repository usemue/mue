# Data model

Readings are small and frequent. The planner keeps the raw readings for a season and a daily summary for good.

## Tables

| Table | Holds | Kept for |
| --- | --- | --- |
| `reading` | One row per sensor every ten minutes | One season |
| `bed_day` | Daily low, high and average per bed | Always |
| `alert` | Dry and frost alerts sent to volunteers | One year |

## Reading

Each reading arrives from the hub in this shape:

```ts
type Reading = {
  sensorId: string;
  takenAt: string; // ISO 8601, hub clock
  moisture: number; // percent
  soilTempC: number;
};
```

### Summaries

A nightly job folds the day's readings into `bed_day` and drops readings older than the season.
