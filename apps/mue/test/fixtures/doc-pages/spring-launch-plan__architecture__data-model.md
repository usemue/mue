# Data model

Readings are small and frequent. The planner keeps the raw readings for a season and a daily summary for good.

## Tables

| Table | Holds | Kept for |
| --- | --- | --- |
| `reading` | One row per sensor every ten minutes | One season |
| `bed_day` | Daily low, high and average per bed | Always |
| `alert` | Dry and frost alerts sent to volunteers | One year |

## Reading

Each reading carries the sensor ID, the time, moisture and soil temperature.
