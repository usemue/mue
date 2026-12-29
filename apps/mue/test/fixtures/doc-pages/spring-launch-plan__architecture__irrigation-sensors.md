# Irrigation sensors

Forty sensors cover the north and east beds. Each one is configured once, at the hub, with the file below.

```yaml
site: north-gate
interval_minutes: 10
sensors:
  - id: n-01
    bed: tomatoes
    depth_cm: 15
  - id: n-02
    bed: beans
    depth_cm: 20
alerts:
  dry_below: 18
  frost_below_c: 2
```

## Placement

- One sensor per bed, at root depth.
- Keep them at least 30 cm from the drip line.
- Mark each stake with the sensor ID.
