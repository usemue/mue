import { afterAll } from "bun:test";
import { stopTestCluster } from "../src/testkit.ts";

afterAll(() => stopTestCluster());
