# Architecture

Three parts talk to each other: the sensors in the beds, a small hub at each gate and the planner itself.

1. Each sensor reports moisture and soil temperature every ten minutes.
2. The gate hub batches readings and forwards them when it has signal.
3. The planner stores the readings and turns them into watering suggestions.

## Hubs

A hub is a weatherproof box with a battery, a radio and a solar panel. It keeps a week of readings if the network drops.

## Planner

The planner is the same app volunteers already use. It gains a *Sensors* tab and a watering suggestion on each bed.
